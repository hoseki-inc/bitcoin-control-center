import type { SentinelServerOptions } from './main'

const SERVER_RELEASE_PLATFORMS = new Set(['start9', 'umbrel'])

export function cliOptions(argv: readonly string[]): SentinelServerOptions {
  return argv.includes('--desktop')
    ? { connectionProfiles: true, waitForElectrum: false, statementSourceSetting: true }
    : {}
}

export function cliReleaseOptions(
  env: Readonly<Record<string, string | undefined>>,
): Pick<SentinelServerOptions, 'releaseVersion' | 'releasePlatform'> {
  const version = env['SENTINEL_RELEASE_VERSION']
  const platform = env['SENTINEL_RELEASE_PLATFORM']
  if (version === undefined && platform === undefined) {
    return {}
  }
  return {
    releaseVersion: version ?? '',
    releasePlatform: platform !== undefined && SERVER_RELEASE_PLATFORMS.has(platform) ? platform : '',
  }
}
