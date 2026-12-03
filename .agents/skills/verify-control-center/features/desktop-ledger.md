# Packaged App — Ledger Nano S Plus & Disconnect (Agent)

Proves the packaged macOS Electron app connects and signs on a Nano S Plus emulator and handles mid-flow Ledger disconnect cleanly over the preferred SOCKS5 + WebHID shim route.

## Sub-features

Proves: `nanosp-and-disconnect`

## How to get to it (user POV)

- Packaged macOS Electron app launched with `helpers/verify launch --electron --emulator ledger --ledger-model nanosp` and seeded (`helpers/verify seed`).
- `/accounts/verify/ledger` and `/accounts/:claimId/signing`.

## Driving it with the browser

1. Launch with `helpers/verify launch --electron --emulator ledger --ledger-model nanosp --run <runId>`, seed, run `helpers/verify doctor`, and begin evidence (`helpers/verify evidence start` + `helpers/verify evidence begin desktop-ledger`).
2. Connect over CDP, unlock with `VERIFY_PIN`, navigate to `/accounts/verify/ledger` (via in-app links), click `Connect Ledger`, wait for `is connected`, click `Continue`, wait for `Scan complete!`, select `Bitcoin 1`, and continue to signing.
3. Advance to `Prove Control`, click `Prove Control`, wait for `screen=review`, then run `helpers/verify emulator disconnect --device ledger --run <runId>`. Confirm the UI reports the disconnect and the claim remains `pending`.
4. Replug with `helpers/verify emulator fault --device ledger --mode ok --run <runId>`, click `Retry`, prove control, approve with `helpers/verify emulator press --device ledger --run <runId>`, and confirm `Ledger Verified!` and receipt reload.
5. Run `helpers/verify doctor --save`, record `helpers/verify evidence record desktop-ledger --status verified --run <runId>`, and clean up.

## Gotchas

- Requires an unlocked macOS GUI session and a built packaged app (`./desktop/build.sh`).
