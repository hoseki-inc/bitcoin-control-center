import { VersionInfo } from '@start9labs/start-sdk'

export const v1_4_6_0 = VersionInfo.of({
  version: '1.4.6:0',
  releaseNotes: `Better wallet imports and a PIN fix.

- Adding wallets: BlueWallet's "Show XPUB" export now imports. A wallet key Control Center can't read correctly now shows an error, where before it could import the wrong addresses and show a wrong balance.
- Multisig: setup files from more coordinators now import, and each cosigner keeps its own key path.
- PIN: unlocking no longer gets stuck on "PIN accepted."
- Reliability: updated third-party components.

Existing accounts, settings, and statements carry over automatically.`,
  migrations: {},
})
