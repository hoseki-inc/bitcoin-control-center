# Trezor Account Types and Custom Name

An agent-driven walk that connects a Trezor loaded with the `primary` seed (`abandon ... about`), picks nested SegWit (`m/49'`, `0.15000000 BTC`) and legacy (`m/44'`, `0.05000000 BTC`) accounts through `emulator pick`, edits the account display name on `Account Connected` before saving, and verifies the saved name and derivation path in Sentinel.

## Sub-features

Proves: `account-type`

## How to get to it (user POV)

- Accounts, link `Add Account`, tile `Trezor`, or `/accounts/verify/trezor`.

## Driving it with the browser

Preconditions: a fresh run launched with `helpers/verify launch --emulator trezor --trezor-model safe5 --emulator-seed primary --run <run-id>`, seeded, doctor passing. Run `helpers/verify evidence start --run <run-id>` and `helpers/verify evidence begin add-trezor-account-type --run <run-id>` before driving the browser. Open the app at the `open:` drive URL and confirm `window.__bccVerifyTrezor` and zero requests to `trezor.io` / `*.trezor.io`.

Steps:

- **Nested SegWit (`m/49'`, `0.15000000 BTC`) + editable name**: open `/accounts/verify/trezor`, click `Next` (`getFeatures`), click `Next` (`selectAccount`). Run `helpers/verify emulator pick --device trezor --account segwit --run <run-id>`, confirm the on-device xpub prompt, and run `helpers/verify emulator press --device trezor --run <run-id>`. On `Account Connected`, confirm balance `0.15000000 BTC`. Click `Expand wallet details`, edit the account name input to `Safe 5 Nested Savings` (blur so the change commits), then click `Yes, Continue`. Note `<segwit-id>` from `/accounts/<segwit-id>/signing`. Advance through `Next`, `Next`, `Prove Control`, approve on device with `emulator press`, and confirm `Trezor Verified!` and `0.15000000` BTC. Query Sentinel (`SELECT a.id, a.display_name, a.status, k.derivation_path, k.model FROM accounts a JOIN keystores k ON k.account_id = a.id WHERE a.id = '<segwit-id>'`) and confirm `display_name='Safe 5 Nested Savings'`, `status='verified'`, `derivation_path='m/49h/0h/0h'`, `model='Safe 5'`.
- **Legacy (`m/44'`, `0.05000000 BTC`)**: open `/accounts/verify/trezor`, click `Next`, click `Next`, run `helpers/verify emulator pick --device trezor --account legacy --run <run-id>`, and approve the on-device xpub check with `emulator press`. On `Account Connected`, confirm balance `0.05000000 BTC`, click `Yes, Continue`, and confirm `/accounts/<legacy-id>/signing` shows path `m/44'/0'/0'/0/0` (and optionally sign it to `verified`).
- **Finish**: capture browser screenshot, save `helpers/verify doctor --run <run-id> --save <attempt>`, write `trace.md`, record `helpers/verify evidence record add-trezor-account-type --status verified --run <run-id>`, and run `helpers/verify cleanup --run <run-id>`.

## Gotchas

- The `primary` seed (`--emulator-seed primary`) is required here because `secondary` is only funded on `m/84'`, whereas `primary` is funded on `m/84'` (0.20 BTC), `m/49'` (0.15 BTC), and `m/44'` (0.05 BTC).
- Blur the display name input (or press Tab) after editing so `HardwareWalletCard` commits the updated name before clicking `Yes, Continue`.
