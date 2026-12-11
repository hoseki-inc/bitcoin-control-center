# Settings with dormant Tor

## Sub-features

Proves: `tor-dormant`

## How to get to it (user POV)

Unlock and open Settings from the sidebar. Choose New connection.

## Driving it with CDP (`helpers/verify launch --electron --tor-dormant`)

Preconditions: a dedicated seeded macOS run with `helpers/verify launch --electron --tor-dormant`, seed and passing doctor. Pair with settings-electrum-tor on its own run.

- Before Electron starts, launch generates private state with bundled Tor, stops cleanly, sets one dormant bit and checks the current consensus. Require the old policy to bind and stay at zero through its deadline on a copy while the awake copy reaches ready. Check logs/tor-seed.json and the run's dormant bit before the first click. Never copy real data or include state in evidence.
- Capture Connect via Tor off. Click its label once. Poll portalProve.settings.electrumStatus from the page through settlement. Require attempt one ready with SOCKS bound, data-tor="ready" on the label and the switch still checked. Capture the settled state. Leave the form unsaved.
- Check the same stored proof as settings-electrum-tor. The active profile still points at the direct fake and no profile uses Tor. Run doctor.

## Gotchas

A bound proxy alone cannot pass. Save tor.json with the first outcome. After failure run a separate fresh control, keeping the original input intact. A successful control leaves the journey failed. Dual failure or an unsettled harness is unresolved and blocks sign-off.
