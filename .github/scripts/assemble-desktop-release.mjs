// Adds both verified desktop installers to a staged StartOS release, after checking each one
// was built for this exact release version and source commit.
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const AZURE_WINDOWS_SIGNING = 'Azure Artifact Signing'
export const UNSIGNED_WINDOWS_SIGNING = 'no publisher signing configured'

const BUILDS = [
  { platform: 'mac', arch: 'arm64', ext: 'dmg' },
  { platform: 'win', arch: 'x64', ext: 'exe' },
]

/**
 * Reads an optional string field from a build report.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function optionalField(value, key) {
  if (!(value instanceof Object) || !Object.hasOwn(value, key)) {
    return undefined
  }
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

/** @param {unknown} signing */
function isTestSigningMode(signing) {
  return Object.prototype.toString.call(signing) === '[object String]' && /^test\b/i.test(String(signing).trim())
}

/**
 * Formats the Desktop installers release-note section for the given Windows signing mode.
 * @param {unknown} winSigning
 * @returns {string}
 */
export function formatDesktopReleaseNotes(winSigning) {
  if (isTestSigningMode(winSigning)) {
    throw new Error('Refusing to format release notes for a test-signed Windows build')
  }
  let signingSentence
  if (winSigning === AZURE_WINDOWS_SIGNING) {
    signingSentence =
      'The macOS installer is signed with a Developer ID and notarized by Apple. The Windows installer and its programs are signed and timestamped (the verified publisher is recorded in DESKTOP_BUILDS.json). Windows SmartScreen can still warn on early downloads.'
  } else if (winSigning === undefined || winSigning === UNSIGNED_WINDOWS_SIGNING) {
    signingSentence =
      'The macOS installer is signed with a Developer ID and notarized by Apple. The Windows installer has no publisher signature yet, so Windows SmartScreen warns before it runs.'
  } else {
    throw new Error(`Unexpected Windows signing mode: ${JSON.stringify(winSigning)}`)
  }
  return [
    '',
    '### Desktop installers',
    '',
    'Includes macOS Apple Silicon (ARM64) and Windows x64 installers built from the same source commit as StartOS.',
    '',
    signingSentence,
    '',
    'DESKTOP_BUILDS.json records each installer version, source commit, and checksum. SHA256SUMS covers all three installers and that metadata.',
    '',
  ].join('\n')
}

/**
 * Reads one field of a build report, failing if it's missing.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function field(value, key) {
  if (!(value instanceof Object) || !Object.hasOwn(value, key)) {
    throw new Error(`Desktop build report is missing ${key}`)
  }
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

/** @param {string | Buffer} bytes */
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Validates both native builds before adding them to the staged StartOS release.
 * @param {string} downloads Directory holding the downloaded Bitcoin-Control-Center-<platform>-<arch> artifacts.
 * @param {string} output Release staging directory, already holding the StartOS SHA256SUMS.
 * @param {string} version Release version, such as 0.2.6:0.
 * @param {string} sourceCommit Full source commit the release is built from.
 * @param {{ requireWindowsSigning?: boolean, appendNotes?: string }} [options]
 * @returns {void}
 */
export function assembleDesktopRelease(downloads, output, version, sourceCommit, options = {}) {
  if (!/^\d+\.\d+\.\d+:\d+$/.test(version) || !/^[a-f0-9]{40}$/.test(sourceCommit)) {
    throw new Error('Expected a protected release version and exact source commit')
  }
  const { requireWindowsSigning = false, appendNotes } = options
  const tag = `v${version.replace(':', '_')}`
  // Every build is checked before anything is copied, so a mismatch never leaves half a release.
  const builds = BUILDS.map(({ platform, arch, ext }) => {
    const directory = join(downloads, `Bitcoin-Control-Center-${platform}-${arch}`)
    /** @type {unknown} */
    const report = JSON.parse(readFileSync(join(directory, `${platform}.json`), 'utf8'))
    const file = `Bitcoin-Control-Center-${tag}-${platform}-${arch}.${ext}`
    if (
      field(report, 'platform') !== platform ||
      field(report, 'arch') !== arch ||
      field(report, 'releaseVersion') !== version ||
      field(report, 'desktopVersion') !== version.split(':')[0] ||
      field(report, 'tag') !== tag ||
      field(report, 'sourceCommit') !== sourceCommit ||
      field(report, 'sourceDirty') !== false ||
      field(report, 'file') !== file
    ) {
      throw new Error(`Desktop ${platform} build identity does not match the release`)
    }
    const signing = optionalField(report, 'signing')
    if (isTestSigningMode(signing)) {
      throw new Error(`Refusing to assemble test-signed ${platform} build`)
    }
    if (platform === 'win' && requireWindowsSigning && signing !== AZURE_WINDOWS_SIGNING) {
      throw new Error(`Windows publisher signing is required, but build report has signing=${JSON.stringify(signing)}`)
    }
    const source = join(directory, file)
    const checksum = sha256(readFileSync(source))
    if (field(report, 'sha256') !== checksum) {
      throw new Error(`Desktop ${platform} checksum mismatch`)
    }
    return { platform, report, signing, source, file, checksum }
  })

  // Keep the already-verified StartOS package checksum alongside the desktop assets.
  const checksums = readFileSync(join(output, 'SHA256SUMS'), 'utf8').trimEnd().split('\n')
  for (const { source, file, checksum } of builds) {
    copyFileSync(source, join(output, file))
    checksums.push(`${checksum}  ${file}`)
  }
  const metadata = `${JSON.stringify(
    builds.map(({ report }) => report),
    null,
    2,
  )}\n`
  writeFileSync(join(output, 'DESKTOP_BUILDS.json'), metadata)
  checksums.push(`${sha256(metadata)}  DESKTOP_BUILDS.json`)
  writeFileSync(join(output, 'SHA256SUMS'), `${checksums.join('\n')}\n`)
  if (appendNotes !== undefined) {
    const winBuild = builds.find(({ platform }) => platform === 'win')
    appendFileSync(appendNotes, formatDesktopReleaseNotes(winBuild?.signing))
  }
}

/**
 * Parses CLI arguments for assemble-desktop-release.mjs.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {string[]} */
  const positional = []
  let requireWindowsSigning = false
  /** @type {string | undefined} */
  let appendNotes
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--require-windows-signing') {
      requireWindowsSigning = true
    } else if (arg === '--append-notes') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error('Expected a file path after --append-notes')
      }
      appendNotes = next
      i += 1
    } else if (arg?.startsWith('--') === true) {
      throw new Error(`Unknown option: ${arg}`)
    } else if (arg !== undefined) {
      positional.push(arg)
    }
  }
  const [downloads, output, version, sourceCommit] = positional
  if (
    positional.length !== 4 ||
    downloads === undefined ||
    output === undefined ||
    version === undefined ||
    sourceCommit === undefined
  ) {
    throw new Error(
      'Usage: assemble-desktop-release.mjs <downloads> <output> <version> <source commit> [--require-windows-signing] [--append-notes <file>]',
    )
  }
  return { downloads, output, version, sourceCommit, options: { requireWindowsSigning, appendNotes } }
}

const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const { downloads, output, version, sourceCommit, options } = parseArgs(process.argv.slice(2))
  assembleDesktopRelease(downloads, output, version, sourceCommit, options)
}
