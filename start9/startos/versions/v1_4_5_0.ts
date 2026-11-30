import { VersionInfo } from '@start9labs/start-sdk'

export const v1_4_5_0 = VersionInfo.of({
  version: '1.4.5:0',
  releaseNotes: `Better privacy and reliability.

- Manual accounts: invalid amounts are now caught before they're saved.
- Updates: the update check is now anonymous and goes over Tor when Tor is on.
- Reliability: general fixes and updated third-party components.

Existing accounts, settings, and statements carry over automatically.`,
  migrations: {},
})
