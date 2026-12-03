import { Err, type Result } from '@hoseki/packages/result'
import {
  type EmulatorSeedName,
  type EmulatorState,
  type RunPaths,
  type TrezorModel,
  captureDockerDaemon,
  trezorEmuCacheDir,
} from '../run'
import { type TrezorBridgeRequest, releaseTrezor, reserveTrezor, startTrezorEmulator } from './trezor'
import { ensureTrezorEmu, ensureTrezorRuntimeImage, trezorDockerArch } from './trezor-image'

export interface TrezorLaunch {
  model: TrezorModel
  seed: EmulatorSeedName
  bridge?: TrezorBridgeRequest
  registerInRunState?: boolean
  log?: (line: string) => void
}

/**
 * Reserves the Trezor start under the run lock, discovers the Docker daemon and platform arch, ensures the
 * pinned emulator binary and content-hashed runtime image exist, and starts + seed-checks the emulator.
 */
export async function startTrezor(paths: RunPaths, launch: TrezorLaunch): Promise<Result<EmulatorState, string>> {
  const log = launch.log ?? console.log
  const reserved = await reserveTrezor(paths, launch.registerInRunState !== false)
  if (reserved.isErr()) {
    return Err(reserved.unwrapErr())
  }
  const reservation = reserved.unwrap()
  try {
    const daemon = captureDockerDaemon()
    if (daemon.isErr()) {
      return Err(daemon.unwrapErr())
    }
    const arch = trezorDockerArch(daemon.unwrap())
    if (arch.isErr()) {
      return Err(arch.unwrapErr())
    }
    const cacheDir = trezorEmuCacheDir()
    const [binary, image] = await Promise.all([
      ensureTrezorEmu({ cacheDir, arch: arch.unwrap(), model: launch.model, log }),
      ensureTrezorRuntimeImage({ cacheDir, arch: arch.unwrap(), daemon: daemon.unwrap(), log }),
    ])
    if (binary.isErr()) {
      return Err(binary.unwrapErr())
    }
    if (image.isErr()) {
      return Err(image.unwrapErr())
    }
    log(`Starting Trezor emulator (${launch.model}, seed ${launch.seed}) on linux/${arch.unwrap()}`)
    return await startTrezorEmulator(
      paths,
      {
        model: launch.model,
        seed: launch.seed,
        arch: arch.unwrap(),
        daemon: daemon.unwrap(),
        imageRef: image.unwrap(),
        binaryPath: binary.unwrap(),
        bridge: launch.bridge,
        registerInRunState: launch.registerInRunState,
      },
      { reservation },
    )
  } catch (error) {
    return Err(error instanceof Error ? error.message : String(error))
  } finally {
    await releaseTrezor(paths, reservation)
  }
}
