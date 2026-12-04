# Trezor

A user connects a Trezor, confirms the account xpub on the device, and proves control by signing a message on the device. Rejecting on the device keeps the claim pending and allows signing again via `Retry`. This recipe drives the run's emulated Trezor on a Safe 5 (`secondary` seed, `0.12000000 BTC`), then connects and signs a second account on a Safe 3 (`primary` seed, `0.20000000 BTC`), verifying both stored signatures with the BIP-322 oracle and confirming both receipts survive reload.

## Sub-features

Proves: `connect`, `sign`, `user-reject`, `suite-cancel`, `disconnect`, `bad-signature`

## How to get to it (user POV)

- Accounts, link `Add Account`, tile `Trezor`.
- `/accounts/verify/trezor` directly.
- A pending Trezor account's `/accounts/<id>/signing`, to sign again.

This recipe drives the first entry point, and comes back to signing through `Retry`.

## Driving it with the browser

Preconditions: a run launched with `helpers/verify launch --emulator trezor --trezor-model safe5` (manual mode, default `secondary` seed), seeded, doctor passing. Open the app at the `open:` URL launch printed (the bridge's drive URL), never the Sentinel URL: only the drive URL reaches the Trezor stand-in. Confirm `window.__bccVerifyTrezor.wsRoute === "/__bcc_verify/trezor/connect-ws"` and zero requests to `trezor.io` or `*.trezor.io`.

Steps:

- **Device details (Safe 5)**: Accounts, link `Add Account`, tile `Trezor`. Heading `Verifying Ownership With Your Trezor` shows `Back` and `Next`. Click `Next`; heading becomes `Choose Your Trezor Account` (`getFeatures` logged in the bridge).
- **Connect (Safe 5)**: click `Next`. When `emulator status --device trezor` shows the picker waiting, run `helpers/verify emulator pick --device trezor --account normal`. Confirm an on-device prompt appears (`screen=review` or `screen=confirm`), then run `helpers/verify emulator press --device trezor` to approve the on-device xpub check. Heading becomes `Account Connected` with the Safe 5 image (`alt="Trezor Safe 5"`, `trezor-safe-5.png`) and balance `0.12000000 BTC`; clicking `Expand wallet details` reveals the editable name input `Trezor Safe 5 (Verify Trezor)`. Click `Yes, Continue`. The URL becomes `/accounts/<id>/signing`; note `<id>`.
- **Prove Control & User reject**: click `Next`, `Next`. `Proving Control With Your Trezor` shows address `bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk` and path `m/84'/0'/0'/0/0`. Query the database (`accounts`, `keystores`, `challenges`, `signed_messages`) into `stored-safe5-connect.json`: `status=pending`, `wallet=trezor`, `model=Safe 5`, `derivation_path=m/84h/0h/0h`, `is_satisfied=0`, `signature=null`, `signed_at=null`. Click `Prove Control`, wait for the on-device prompt, save a device screenshot, then run `helpers/verify emulator reject --device trezor`. The page shows `The user cancelled the action on the device.` and `Retry`. Query the database into `stored-safe5-rejected.json`: unchanged claim/challenge/message IDs, `status=pending`, `is_satisfied=0`, `signature=null`, `signed_at=null`.
- **Suite cancel (`suite-cancel`)**: run `helpers/verify emulator fault --device trezor --mode suite-cancel`, confirm `helpers/verify doctor` fails, click `Retry` -> `Next`, `Next`, `Prove Control`, confirm the page shows `The user cancelled the action.` and the claim stays `pending`. Clear with `emulator fault --device trezor --mode ok` and confirm `doctor` passes.
- **Mid-sign disconnect & replug (`disconnect`)**: click `Retry` -> `Next`, `Next`, `Prove Control`, wait for the on-device prompt, run `helpers/verify emulator disconnect --device trezor`, confirm `helpers/verify doctor` fails and the UI shows a disconnect error while the claim stays `pending`. Replug with `emulator fault --device trezor --mode ok` and confirm `doctor` passes.
- **Corrupted signature (`bad-signature`)**: run `helpers/verify emulator fault --device trezor --mode bad-sig`, confirm `helpers/verify doctor` fails, click `Retry` -> `Next`, `Next`, `Prove Control`, wait for the prompt, approve with `emulator press --device trezor`, and confirm the page shows `Invalid signature` while the claim stays `pending`. Clear with `emulator fault --device trezor --mode ok` and confirm `doctor` passes.
- **Sign (Safe 5)**: click `Retry` (reloads `/accounts/<id>/signing`), click `Next`, `Next`, `Prove Control`, wait for the prompt, and run `helpers/verify emulator press --device trezor`. The URL becomes `/accounts/verify/receipt/<id>`, headed `Trezor Verified!`, showing `0.12000000` BTC. Query the database into `stored-safe5-verified.json`: unchanged IDs, `status=verified`, `model=Safe 5`, `address=bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk`, `is_satisfied=1`, non-null `signed_at`. Verify `signature` and `message_text` with the BIP-322 oracle against `bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk`, and verify it fails for an altered message and for `bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`. Reload the receipt page and confirm `Trezor Verified!` and `0.12000000` BTC still show.
- **Connect & Sign (Safe 3)**: run `helpers/verify emulator stop --device trezor`, then `helpers/verify emulator start --device trezor --model safe3 --seed primary --bridge`. Open `/accounts/verify/trezor` on the new `open:` drive URL it printed and confirm `window.__bccVerifyTrezor`. Click `Next`, `Next`, run `helpers/verify emulator pick --device trezor --account normal`, wait for the xpub prompt, and run `helpers/verify emulator press --device trezor`. Confirm `Account Connected`, Safe 3 image (`alt="Trezor Safe 3"`, `trezor-safe-3.png`), balance `0.20000000 BTC`, and name `Trezor Safe 3 (Verify Trezor)`. Click `Yes, Continue`, `Next`, `Next`, `Prove Control`, wait for the prompt, and run `helpers/verify emulator press --device trezor`. Confirm `/accounts/verify/receipt/<safe3-id>` shows `Trezor Verified!` and `0.20000000` BTC, verify `model=Safe 3` and the stored signature via the BIP-322 oracle (against `bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`, rejecting altered message and `bc1qannfxke2tfd4l7vhepehpvt05y83v3qsf6nfkk`), and confirm the receipt survives reload.
- **More models**: repeat the Safe 3 steps for each model below, each on its own funded account, since the app refuses a second account with the same descriptor. Each receipt shows `Trezor Verified!` and its balance, and the stored row has the model, path and address shown.
  - `--model modelt --seed primary`, pick `segwit`: `0.15000000 BTC`, photo `Trezor Model T`, name `Trezor T (Verify Trezor)`, model `T`, `m/49h/0h/0h`, address `37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf`.
  - `--model safe3-t2b1 --seed primary`, pick `legacy`: `0.05000000 BTC`, photo `Trezor Safe 3`, name `Trezor Safe 3 (Verify Trezor)`, model `Safe 3 (Bitcoin-only)`, `m/44h/0h/0h`, address `1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA`.
  - `--model safe7 --seed secondary`, pick `segwit`: `0.07000000 BTC`, photo `Trezor 1` and no stored model (the app maps neither), name `Trezor Safe 7 (Verify Trezor)`, `m/49h/0h/0h`, address `3L6TyTisPBmrDAj6RoKmDzNnj4eQi54gD2`.
  - `--model one --seed secondary`, pick `legacy`: `0.03000000 BTC`, photo `Trezor 1`, name `Trezor 1 (Verify Trezor)`, model `One`, `m/44h/0h/0h`, address `1JAd7XCBzGudGpJQSDSfpmJhiygtLQWaGL`.

## Gotchas

- Every `emulator start` gets a new bridge with a new drive URL, in manual mode unless `--auto-approve` is passed. Open the Safe 3 flow at the new `open:` URL printed by `emulator start`.
- `Retry` on the signing error reloads `/accounts/<id>/signing`. Click `Next`, `Next`, `Prove Control` again after reload.
- In manual mode, `selectAccount` waits for `emulator pick` before prompting on the device; approve the on-device xpub check with `emulator press`.
