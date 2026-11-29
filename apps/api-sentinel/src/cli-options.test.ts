import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cliOptions, cliReleaseOptions } from './cli-options'

describe('cliOptions and cliReleaseOptions', () => {
  it('enables desktop options only when --desktop is passed', () => {
    expect(cliOptions(['node', 'cli.js'])).toEqual({})
    expect(cliOptions(['node', 'cli.js', '--desktop'])).toEqual({
      connectionProfiles: true,
      waitForElectrum: false,
      statementSourceSetting: true,
    })
  })

  it('leaves release options unset when neither release env var is present', () => {
    expect(cliReleaseOptions({})).toEqual({})
  })

  it('passes valid start9 and umbrel release options through', () => {
    expect(
      cliReleaseOptions({
        SENTINEL_RELEASE_VERSION: '1.4.5:0',
        SENTINEL_RELEASE_PLATFORM: 'start9',
      }),
    ).toEqual({
      releaseVersion: '1.4.5:0',
      releasePlatform: 'start9',
    })
    expect(
      cliReleaseOptions({
        SENTINEL_RELEASE_VERSION: '1.4.5:1',
        SENTINEL_RELEASE_PLATFORM: 'umbrel',
      }),
    ).toEqual({
      releaseVersion: '1.4.5:1',
      releasePlatform: 'umbrel',
    })
  })

  it('rejects non-server or missing release platforms by passing empty strings so checks stay off with a warning', () => {
    expect(
      cliReleaseOptions({
        SENTINEL_RELEASE_VERSION: '1.4.5:0',
      }),
    ).toEqual({
      releaseVersion: '1.4.5:0',
      releasePlatform: '',
    })
    expect(
      cliReleaseOptions({
        SENTINEL_RELEASE_PLATFORM: 'umbrel',
      }),
    ).toEqual({
      releaseVersion: '',
      releasePlatform: 'umbrel',
    })
    for (const badPlatform of ['mac', 'windows', 'linux', '']) {
      expect(
        cliReleaseOptions({
          SENTINEL_RELEASE_VERSION: '1.4.5:0',
          SENTINEL_RELEASE_PLATFORM: badPlatform,
        }),
      ).toEqual({
        releaseVersion: '1.4.5:0',
        releasePlatform: '',
      })
    }
  })

  it('keeps dev.ts and env.ts free of SENTINEL_RELEASE_* env reading', () => {
    const devSource = readFileSync(join(import.meta.dirname, 'dev.ts'), 'utf8')
    const envSource = readFileSync(join(import.meta.dirname, 'env.ts'), 'utf8')
    expect(devSource).not.toContain('cliReleaseOptions')
    expect(devSource).not.toContain('SENTINEL_RELEASE_')
    expect(envSource).not.toContain('SENTINEL_RELEASE_')
  })
})
