import { VersionInfo } from '@start9labs/start-sdk'

export const v1_5_2_0 = VersionInfo.of({
  version: '1.5.2:0',
  releaseNotes: `Clearer account counts and signed Windows installers.

- Accounts: "Verified" now counts only wallets with proof of ownership. Connected exchanges are shown separately as "Connected", so connecting an exchange like Strike no longer makes it look verified.
- Windows: the installer is now signed and timestamped, so Windows can show a verified publisher instead of an unknown one.
- Reliability: updated third-party components.

Existing accounts, settings, and statements carry over automatically.`,
  migrations: {},
})
