# Multisig Verify (Trezor)

Creates a 2-of-3 Native SegWit multisig from the deterministic test descriptor, verifies Key 2 (`secondary` seed) carrying through the BIP-48 warning and checking the P2PKH cosigner oracle while the claim stays pending, verifies the `empty` seed error (`No trezor account found matching any keystore xpub`) leaves keystores unchanged, then switches to `primary` seed to sign Key 1 and complete `Multisig Verified!`.

## Sub-features

Proves: `pick-device`, `check-device`, `key-receipt`, `final-receipt`

## How to get to it (user POV)

- `/multisig/create` at the Trezor bridge's `open:` URL.
- `/multisig/:claimId` hub -> `Trezor` tile -> `Check Now` -> `Continue` -> `Prove Control`.

## Driving it with the browser

1. Open `<driveUrl>/multisig/create`, click `Next`, click `Paste Your Multisig Descriptor`, paste `EMULATOR_MULTISIG_2OF3.descriptor`, click `Verify Descriptor`, confirm `2 of 3 Multisig Wallet`, enter name `Verify Multisig Trezor`, and click `Next`.
2. On `/multisig/<claimId>`, click `Trezor`, click `Check Now`, confirm `Wallet Identified`, click `Continue`, advance to `Prove Control`, click `Prove Control`, and approve on-device with `helpers/verify emulator press --device trezor`.
3. Confirm `Key Verified!`, verify the Key 2 P2PKH signature with the BIP-322 oracle and negatives, and confirm the claim stays `pending` (`is_satisfied=0`).
4. Stop the Trezor (`helpers/verify emulator stop --device trezor`) and start with `--seed empty --bridge`. Open `<emptyDriveUrl>/multisig/<claimId>`, click `Trezor`, click `Check Now`, confirm `No trezor account found matching any keystore xpub`, and confirm keystores are unchanged.
5. Stop the Trezor and start with `--seed primary --bridge`. Open `<primaryDriveUrl>/multisig/<claimId>`, click `Trezor`, click `Check Now`, confirm `Wallet Identified`, click `Continue`, prove control, approve with `helpers/verify emulator press --device trezor`, confirm `Multisig Verified!`, and verify both P2PKH signatures with the oracle (`status='verified'`, `is_satisfied=1`).
6. Run `helpers/verify doctor --save` and `helpers/verify evidence record multisig-verify-trezor --status verified`.

## Gotchas

- Trezor Safe 5 displays a BIP-48 danger warning before confirming the multisig message signature; `helpers/verify emulator press --device trezor` advances through the warning menu (`info` -> `yes` -> `next` -> `yes`).
- Sentinel verifies BIP-48 multisig cosigner signatures against the derived **P2PKH** (`1...`) cosigner address.
