# Rename Multisig Key (Trezor, Agent)

Renames a Trezor-signed multisig keystore from Key Details and confirms the new keystore name persists across reload in both the UI and Sentinel's database.

## Sub-features

Proves: `rename-key`

## How to get to it (user POV)

- Run launched with `helpers/verify launch --emulator trezor --trezor-model safe5` and seeded (`helpers/verify seed`).
- `/multisig/:claimId` or `/accounts/:claimId` (Key Details on an identified or signed Trezor keystore).

## Driving it with the browser

1. Identify and sign a Trezor keystore on a 2-of-3 multisig claim (or reuse the verified multisig claim from `multisig-verify-trezor`).
2. Open the Trezor-signed key's Key Details, rename the keystore to a new name, and save.
3. Reload the page and confirm the updated keystore name is shown in the UI and stored in Sentinel's `keystores` table.
4. Record evidence (`helpers/verify evidence record accounts-rename-key-trezor --status verified --run <runId>`).

## Gotchas

- Only identified or signed keystores can be renamed.
