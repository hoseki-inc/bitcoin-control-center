import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import asar from '@electron/asar'
import { create } from 'tar'
import lockfile from '../package-lock.json' with { type: 'json' }
import { elevate, sha256, uninstaller } from './win-sign-hook.mjs'

export function isPE(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 64 || bytes.readUInt16LE() !== 0x5a4d) {
    return false
  }
  const offset = bytes.readUInt32LE(60)
  return offset + 4 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550
}

export function checkArchive(archive = 'release/win-unpacked/resources/app.asar') {
  for (const entry of asar.listPackage(archive)) {
    const name = entry.slice(1)
    const info = asar.statFile(archive, name, false)
    if (!('files' in info) && !('link' in info) && !info.unpacked && isPE(asar.extractFile(archive, name))) {
      throw new Error(`PE inside app.asar: ${name}`)
    }
  }
}

function describeFile(root = 'release/pe', path = uninstaller) {
  const bytes = readFileSync(join(root, path))
  return { pe: isPE(bytes), entry: { path, size: bytes.length, sha256: sha256(bytes) } }
}

function comparePath(left = { path: '' }, right = { path: '' }) {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
}

export function inventoryTree(root = resolve('release/win-unpacked')) {
  const pe = []
  const nonPe = []
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      throw new Error('Unexpected link in Windows tree')
    }
    if (!entry.isFile()) {
      continue
    }
    const path = relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/')
    const described = describeFile(root, path)
    if (described.pe) {
      pe.push(described.entry)
    } else {
      nonPe.push(described.entry)
    }
  }
  pe.sort(comparePath)
  nonPe.sort(comparePath)
  return { pe, nonPe }
}

export function inventory(root = resolve('release/win-unpacked')) {
  return inventoryTree(root).pe
}

export function inventoryNonPE(root = resolve('release/win-unpacked')) {
  return inventoryTree(root).nonPe
}

export const requiredFiles = [
  'Bitcoin Control Center.exe',
  'd3dcompiler_47.dll',
  'ffmpeg.dll',
  'resources/tor/tor.exe',
  'resources/app.asar.unpacked/node_modules/@libsql/win32-x64-msvc/index.node',
  elevate,
]

export function assertRequiredFiles(files = [{ path: '' }]) {
  for (const path of requiredFiles) {
    if (!files.some((file) => file.path === path)) {
      throw new Error(`Missing PE: ${path}`)
    }
  }
}

async function stage() {
  const tree = resolve('release/win-unpacked')
  const bundle = 'release/pe'
  rmSync(bundle, { recursive: true, force: true })
  mkdirSync(bundle)
  checkArchive()
  const { pe: files, nonPe: nonPeFiles } = inventoryTree(tree)
  assertRequiredFiles(files)
  if (!nonPeFiles.some((file) => file.path === 'resources/app.asar')) {
    throw new Error('Missing non-PE: resources/app.asar')
  }
  for (const { path } of files) {
    mkdirSync(dirname(join(bundle, path)), { recursive: true })
    copyFileSync(join(tree, path), join(bundle, path))
  }
  copyFileSync('release/uninstaller.exe', join(bundle, uninstaller))
  const captured = describeFile()
  if (!captured.pe) {
    throw new Error('Invalid NSIS uninstaller')
  }
  files.push(captured.entry)
  files.sort(comparePath)
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const releaseVersion = execFileSync(process.execPath, ['../start9/scripts/version.mjs', 'get'], {
    encoding: 'utf8',
  }).trim()
  const lock = readFileSync('package-lock.json')
  const packages = lockfile.packages
  const manifest = {
    schema: 1,
    sourceCommit,
    releaseVersion,
    lockSha256: sha256(lock),
    electron: packages['node_modules/electron'].version,
    builder: packages['node_modules/app-builder-lib'].version,
    unsignedElevateSha256: files.find((file) => file.path === elevate).sha256,
    files,
    nonPeFiles,
  }
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(manifest, null, 2))
  await create({ cwd: bundle, file: resolve('release/pe.tar'), portable: true }, [
    'manifest.json',
    ...files.map((file) => file.path),
  ])
  await create({ cwd: tree, file: resolve('release/unpacked.tar'), portable: true }, readdirSync(tree))
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  await stage()
}
