# Packaged App — Ledger Connect, Reject & Sign

Drives the packaged macOS Electron app through the run's loopback SOCKS5 proxy into the Ledger bridge's page proxy (serving Sentinel byte-for-byte with the WebHID shim, zero product changes), proves Flex account discovery, on-device reject keeping the claim pending, and on-device sign with the BIP-322 oracle and receipt reload.

## Sub-features

Proves: `connect-and-sign`, `user-reject`

## How to get to it (user POV)

- Packaged macOS Electron app launched with `helpers/verify launch --electron --emulator ledger --ledger-model flex` and seeded (`helpers/verify seed`).
- `/accounts/verify/ledger` and `/accounts/:claimId/signing`.

## Driving it with the browser

1. Connect to the packaged Electron app over its CDP port (`run.json` `cdpPort`). Without issuing a masking `page.goto`, confirm the first opened window already has both `window.desktop` and the injected WebHID shim (`Symbol.for('bcc-verify.webhid-shim') in navigator`).
2. Unlock with `VERIFY_PIN` if prompted, then navigate via in-app links (`Accounts` -> `Add Account` -> `Ledger`).
3. Click `Connect Ledger`, wait for `is connected`, click `Continue`, wait for `Scan complete!`, select the `0.20000000 BTC` (`Select Bitcoin 1`) account, and click `Yes, Continue`. Save screenshot `packaged-ledger-scan`.
4. Advance to `Prove Control`, click `Prove Control`, wait for `screen=review`, run `helpers/verify emulator reject --device ledger`, confirm the rejection error appears and the claim remains `pending` (`is_satisfied=0`, `signature=null`) in Sentinel's database. Save screenshot `packaged-ledger-reject`.
5. Click `Retry`, advance to `Prove Control`, click `Prove Control`, approve on-device with `helpers/verify emulator press --device ledger`, confirm `/accounts/verify/receipt/<id>` shows `Ledger Verified!`, verify the stored BIP-322 signature with altered-message and other-key negatives, and reload the receipt. Save screenshot `packaged-ledger-receipt`.
6. Run `helpers/verify doctor --save` and `helpers/verify evidence record packaged-sign-ledger --status verified`.

## Gotchas

- Uses the preferred no-product-change route: the per-run SOCKS5 proxy rewrites the packaged app's Sentinel port to the Ledger bridge's page proxy.
- Requires an unlocked macOS GUI session and a built packaged app (`./desktop/build.sh`).
