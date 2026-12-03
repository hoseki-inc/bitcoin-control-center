# Packaged App — Trezor Connect, Sign & Forced Fallback

Drives the packaged macOS Electron app through the run's per-run loopback SOCKS5 proxy to reach the Trezor Safe 5 emulator, proves device details, single-sig connect and sign (with the BIP-322 oracle and receipt reload), and verifies that killing the proxy fails cleanly with no direct retry to port 21335 and no successful `trezor.io` fallback.

## Sub-features

Proves: `connect-and-sign`, `forced-fallback`

## How to get to it (user POV)

- Packaged macOS Electron app launched with `helpers/verify launch --electron --emulator trezor --trezor-model safe5` and seeded (`helpers/verify seed`).
- `/test/hardware-wallets` for device details and forced-fallback error.
- `/accounts/verify/trezor` for single-sig connect and signing.

## Driving it with the browser

1. Connect to the packaged Electron app over its CDP port (`run.json` `cdpPort`) and unlock with `VERIFY_PIN` if prompted.
2. Verify the renderer-side SOCKS5 nonce probe (`fetch('http://127.0.0.1:21335/__bcc_verify/proxy-nonce')`) returns `trezor-bridge.json`'s `proxyNonce`.
3. Open `/test/hardware-wallets`, click `Show Trezor Device Details`, and confirm Safe 5 (`T3T1`, `Verify Trezor`) details render. Save screenshot `packaged-trezor-details`.
4. Navigate to `/accounts/verify/trezor`, advance to account selection, run `helpers/verify emulator pick --device trezor --account normal` and `helpers/verify emulator press --device trezor`, and confirm `Account Connected` with `0.12000000 BTC`. Save screenshot `packaged-trezor-connected`.
5. Continue to `Prove Control`, click `Prove Control`, approve on-device with `helpers/verify emulator press --device trezor`, confirm `/accounts/verify/receipt/<id>` shows `Trezor Verified!` (`0.12000000`), verify the stored BIP-322 signature with altered-message and other-key negatives, and reload the receipt. Save screenshot `packaged-trezor-receipt`.
6. Return to `/test/hardware-wallets`, disable only the 21335 proxy path (keeping the fake Suite alive and optionally binding a counting TCP decoy on `127.0.0.1:21335`), and click `Show Trezor Device Details`. Confirm the text box shows `Unable to read Trezor device details. Please try again.` without closing any popup first, bridge calls do not increase, decoy connections remain 0, any fallback popup opens only to the Suite URL and is refused (`chrome-error://chromewebdata/`), and zero `trezor.io` requests succeed. Close any still-open refused popup during teardown, re-enable the proxy, and save screenshot `packaged-trezor-forced-fallback`.
7. Run `helpers/verify doctor --save` and `helpers/verify evidence record packaged-sign-trezor --status verified`.

## Gotchas

- Requires an unlocked macOS GUI session and a built packaged app (`./desktop/build.sh`).
- Never bind `127.0.0.1:21335` inside the bridge; the per-run SOCKS5 proxy rewrites `127.0.0.1:21335` to this run's ephemeral bridge port so parallel runs and real Trezor Suite Desktop stay isolated.
