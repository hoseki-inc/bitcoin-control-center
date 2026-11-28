import { VersionInfo } from '@start9labs/start-sdk'

export const v1_4_4_0 = VersionInfo.of({
  version: '1.4.4:0',
  releaseNotes: `A smoother window on Mac and a few small fixes.

- Mac: resizing the window is smooth again.
- Connecting: if you try an onion address while Tor is off, Control Center now asks you to turn Tor on.
- Reliability: general fixes and updates to third-party components.

Existing accounts, settings, and statements carry over automatically.`,
  migrations: {},
})
