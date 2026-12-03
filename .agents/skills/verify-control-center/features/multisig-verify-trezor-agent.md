# Multisig Verify (Trezor — Resume, Forbidden Path & Rename Key, Agent)

Drives the agent-only Trezor multisig flows over raw CDP: resuming an already-identified keystore (`Continue Verification?`), verifying that a forbidden origin (`m/0'/0'/0'`) surfaces the firmware error in the UI, and renaming a Trezor-signed keystore and confirming the new name survives reload.

## Sub-features

Proves: `resume-identified`

## How to get to it (user POV)

- Run launched with `helpers/verify launch --emulator trezor --trezor-model safe5` and seeded (`helpers/verify seed`).
- `/multisig/:claimId` hub and `/multisig/:claimId/connect/trezor/:keystoreId`.

## Driving it with the browser

1. **Resume identified (`resume-identified`):** Create the 2-of-3 multisig, click `Trezor`, click `Check Now` until `Wallet Identified`, reload or navigate back to the hub and reopen the identified keystore, confirming `Continue Verification?` (or replace device) is shown and resuming completes signing.
2. **Forbidden path (`m/0'/0'/0'`):** Create a 2-of-3 descriptor whose cosigner origin uses `m/0'/0'/0'`, click `Trezor` -> `Check Now` -> sign, and confirm the Trezor firmware forbidden-key-path error surfaces cleanly in the UI.
3. **Rename key (`rename-key`):** On the verified multisig hub or account page, rename the Trezor-signed key, reload the page, and confirm the new keystore name persists in both the UI and Sentinel's database.
4. Record evidence (`helpers/verify evidence record multisig-verify-trezor-agent --status verified`).

## Gotchas

- Keep the run's bridge `open:` URL in use after any `emulator stop` + `emulator start`.
