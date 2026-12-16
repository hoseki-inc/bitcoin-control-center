import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export const uninstaller = 'Uninstall Bitcoin Control Center.exe'
export const elevate = 'resources/elevate.exe'

export function sha256(bytes) {
  if (!Buffer.isBuffer(bytes)) {
    throw new Error('Expected file bytes')
  }
  return createHash('sha256').update(bytes).digest('hex')
}

export function sign({ path = '' }) {
  const setting = process.env['BCC_WIN_SIGN_HOOK']
  if (setting === undefined) {
    return
  }
  if (setting.startsWith('capture=')) {
    if (path.endsWith('__uninstaller.exe')) {
      copyFileSync(path, join(setting.slice(8), 'uninstaller.exe'))
    }
    return
  }
  const outer = process.env['BCC_WIN_INSTALLER']
  if (!setting.startsWith('substitute=') || outer === undefined) {
    throw new Error('Invalid signing hook mode')
  }
  const installer = resolve(outer)
  if (resolve(path) === installer) {
    return
  }
  let name
  let expected
  if (resolve(path) === installer.replace(/exe$/, '__uninstaller.exe')) {
    name = uninstaller
    expected = process.env['BCC_SIGNED_UNINSTALLER']
  } else if (basename(dirname(path)) === 'resources' && basename(path) === 'elevate.exe') {
    if (sha256(readFileSync(path)) !== process.env['BCC_UNSIGNED_ELEVATE']) {
      throw new Error('Unexpected elevate.exe hash')
    }
    name = elevate
    expected = process.env['BCC_SIGNED_ELEVATE']
  } else {
    throw new Error(`Unexpected NSIS signing request: ${path}`)
  }
  const bytes = readFileSync(join(setting.slice(11), name))
  if (sha256(bytes) !== expected) {
    throw new Error(`Invalid signed input: ${name}`)
  }
  writeFileSync(path, bytes)
}
