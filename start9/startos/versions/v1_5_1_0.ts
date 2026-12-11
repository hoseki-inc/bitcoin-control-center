import { VersionInfo } from '@start9labs/start-sdk'

export const v1_5_1_0 = VersionInfo.of({
  version: '1.5.1:0',
  releaseNotes: `Tor connects again for returning desktop users.

- Desktop: if Tor had been idle long enough to go dormant, turning on Connect via Tor could leave it stuck until it timed out after two minutes. Tor now wakes up when the app starts and connects.
- Tor errors: if Tor still can't connect within two minutes, the message no longer tells you to check your network, since the network often isn't the cause.

Existing accounts, settings, and statements carry over automatically.`,
  migrations: {},
})
