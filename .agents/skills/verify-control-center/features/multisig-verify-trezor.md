# Multisig Verify (Trezor)

Creates a 2-of-3 Native SegWit multisig from the deterministic test descriptor, verifies Key 2 (`secondary` seed) carrying through the BIP-48 warning and checking the P2PKH cosigner oracle while the claim stays pending, verifies the `empty` seed error (`No trezor account found matching any keystore xpub`) leaves keystores unchanged, then switches to `primary` seed to sign Key 1 and complete `Multisig Verified!`.

## Sub-features

Proves: `pick-device`, `check-device`, `key-receipt`, `final-receipt`

## How to get to it (user POV)

- `/multisig/create` at the Trezor bridge's `open:` URL.
- `/multisig/:claimId` hub -> `Trezor` tile -> `Check Now` -> `Continue` -> `Prove Control`.

## Driving it with the browser

1. Open `<driveUrl>/multisig/create`, click `Next`, click `Paste Your Multisig Descriptor`, paste `EMULATOR_MULTISIG_2OF3.descriptor`, click `Verify Descriptor`, confirm `2 of 3 Multisig Wallet`, enter name `Verify Multisig Trezor`, and click `Next`.
2. On `/multisig/<claimId>`, click `Trezor`, click `Next`, click `Check Now`, confirm `Wallet Identified`, fill the keystore name (`Trezor Key 2`), click `Continue`, advance to `Prove Control`, click `Prove Control`, and approve on-device with `helpers/verify emulator press --device trezor`.
3. Confirm `Key Verified!`, assert the stored address equals the pinned secondary P2PKH `/0/0` cosigner address (`125TC4YqueRPQjrN9qtrJgNNdo38PQr4AZ`), verify the signature with the oracle (using primary's pinned P2PKH address as the negative), and confirm the claim stays `pending` (`is_satisfied=0`).
4. Snapshot all keystore rows and signing records for the claim. Stop the Trezor (`helpers/verify emulator stop --device trezor`) and start with `--seed empty --bridge`. Open `<emptyDriveUrl>/multisig/<claimId>`, click `Trezor`, click `Next`, click `Check Now`, confirm `No trezor account found matching any keystore xpub`, and confirm the full keystore and signing-records snapshot is unchanged.
5. Stop the Trezor and start with `--seed primary --bridge`. Open `<primaryDriveUrl>/multisig/<claimId>`, click `Trezor`, click `Next`, click `Check Now`, confirm `Wallet Identified`, fill the keystore name (`Trezor Key 1`), click `Continue`, prove control, approve with `helpers/verify emulator press --device trezor`, confirm `Multisig Verified!` at `/accounts/verify/receipt/<claimId>`, reload the receipt and confirm `Multisig Verified!` persists, and verify both pinned P2PKH cosigner addresses (`19UR2SuvBxrYgTodozcD7hhxwekkskMQGc` and `125TC4YqueRPQjrN9qtrJgNNdo38PQr4AZ`) with the oracle (`status='verified'`, `is_satisfied=1`).
6. Run `helpers/verify doctor --save` and `helpers/verify evidence record multisig-verify-trezor --status verified`.

## Gotchas

- Trezor Safe 5 firmware 2.13.1 signs standard BIP-48 `m/48'/0'/0'/2'/0/0` `SPENDWITNESS` without an `UnknownDerivationPath` danger warning (danger-warning approval is covered in `trezor-integration.test.ts` on `m/86'/0'/0'/0/0` `SPENDWITNESS`).
- Sentinel verifies BIP-48 multisig cosigner signatures against the derived **P2PKH** (`1...`) cosigner address.
