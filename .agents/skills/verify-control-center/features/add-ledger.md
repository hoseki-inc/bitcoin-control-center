# Ledger

A user connects a Ledger, picks one of the Bitcoin accounts it finds, and proves control by signing a message on the device. Locked-device and wrong-app faults block scanning until cleared; unplugging mid-prompt, rejecting on the device, and an invalid signature each keep the account pending and allow recovery via Retry on the same claim. A Ledger with no funded accounts finds none. This recipe drives the run's emulated Ledger on a Flex, then one signing on a Nano S Plus.

## Sub-features

Proves: `connect`, `no-wallets`, `sign`, `user-reject`, `locked`, `wrong-app`, `disconnect`, `bad-signature`

## How to get to it (user POV)

- Accounts, link `Add Account`, tile `Ledger`.
- `/accounts/verify/ledger` directly.
- A pending Ledger account's `/accounts/<id>/signing`, to sign again.

This recipe drives the first entry point, and comes back to signing through `Retry`.

## Driving it with the browser

Preconditions: a run launched with `helpers/verify launch --emulator ledger --ledger-model flex`, seeded, doctor passing. Open the app at the `open:` URL launch printed (the bridge's drive URL), never the Sentinel URL: only the drive URL reaches the Ledger. The emulator uses the public `primary` seed, which the fake chain funds on m/84' (0.2 BTC), m/49' (0.15 BTC) and m/44' (0.05 BTC).

Steps:

- **Intro**: Accounts, link `Add Account`, tile `Ledger`. The heading `Verifying Ownership With Your Ledger` shows `Back` and `Next`.
- **Locked**: run `helpers/verify emulator fault --device ledger --mode locked`. Click `Next`. The scan shows `Locked device. Unlock the device and click retry.` and `Retry`. `helpers/verify emulator status --device ledger` shows `screen=idle` and `fault=locked`; `helpers/verify doctor --save <attempt>` fails `emulators` naming the active fault.
- **Wrong app**: run `helpers/verify emulator fault --device ledger --mode wrong-app`. Click `Retry` (if the page returns to the intro, click `Next`). The scan shows `Wrong app open. Please open the Bitcoin app on your device and click retry.` and `Retry`. `emulator status` shows `screen=idle` and `fault=wrong-app`.
- **Connect**: run `helpers/verify emulator fault --device ledger --mode ok`, save a passing `doctor --save <attempt>`, and click `Retry` (and `Next` if on the intro). `Scan complete!` lists three cards named `Bitcoin 1`, with `0.05000000 BTC`, `0.20000000 BTC` and `0.15000000 BTC`, each with a `Select Bitcoin 1` button. Click `Select Bitcoin 1` inside the `0.20000000 BTC` card. `Continue verification with the selected account?` shows `No, Cancel` and `Yes, Continue`. Click `Yes, Continue`. The URL becomes `/accounts/<id>/signing`; note `<id>`.
- **Prove Control**: click `Next`, then `Next`. `Proving Control With Your Ledger` shows the message, address `bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu` and path `m/84'/0'/0'/0/0`. Record the pending claim and its challenge/message IDs with `helpers/verify query --sql "SELECT a.id, a.status, k.derivation_path, c.id AS challenge_id, s.id AS message_id, c.is_satisfied, length(s.signature) AS signature_length, s.signed_at FROM accounts a JOIN keystores k ON k.account_id = a.id JOIN challenges c ON c.account_id = a.id JOIN signed_messages s ON s.challenge_id = c.id AND s.keystore_id = k.id WHERE a.id = '<id>' AND k.wallet = 'ledger'"` into `stored-connect.json`: one row, `pending`, `m/84h/0h/0h`, `is_satisfied=0`, `signature_length=null`, `signed_at=null`. Click `Prove Control`. `emulator status` shows the Flex on `Review message` and the bridge with an APDU waiting; capture `helpers/verify emulator screenshot --device ledger --recipe add-ledger --step before-unplug`.
- **Disconnect**: while `Review message` is on screen, run `helpers/verify emulator disconnect --device ledger`. The page shows the toast `Ledger device disconnected` / `Plug in your device and click in retry.` with `Retry`, and the signing alert `An unknown error occurred when connecting to your Ledger. Please try again.` (known app finding: generic copy instead of a disconnect message). Wait until `emulator status` shows `screen=idle` and `attached=no`; save `emulator screenshot --device ledger --recipe add-ledger --step idle-after-disconnect`, a failing `doctor --save <attempt>`, and run the same SQL query into `stored-disconnected.json` (unchanged IDs, `pending`, `0`, `null`, `null`).
- **Replug & User reject**: run `helpers/verify emulator fault --device ledger --mode ok` (same drive URL, `attached=yes`, bumped generation; save passing `doctor --save <attempt>`). Click `Retry` inside the disconnect toast (or the signing alert's `Retry` if the toast closed); the page reloads on `/accounts/<id>/signing`. Click `Next`, `Next`, `Prove Control`, then run `helpers/verify emulator reject --device ledger`. The page shows the alert `The user rejected the the action on the device.` (known app finding: doubled `the`) and `Retry`. Run the same SQL query into `stored-rejected.json`: unchanged IDs, `pending`, `0`, `null`, `null`.
- **Bad signature**: run `helpers/verify emulator fault --device ledger --mode bad-sig` and save a failing `doctor --save <attempt>`. Click `Retry`, then `Next`, `Next`, `Prove Control`, then `helpers/verify emulator press --device ledger` (real device approval). The page shows `Unknown error: Invalid signature` and `Retry`. Run the same SQL query into `stored-bad-signature.json`: unchanged IDs, `pending`, `0`, `null`, `null`.
- **Sign**: run `helpers/verify emulator fault --device ledger --mode ok` and save a passing `doctor --save <attempt>`. Click `Retry`, then `Next`, `Next`, `Prove Control`, then `helpers/verify emulator press --device ledger`. The URL becomes `/accounts/verify/receipt/<id>`, headed `Ledger Verified!`, with `0.20000000` BTC, `verified`, `Generate Statement` and `View Ledger`.
- **Stored proof**: run the same SQL query (plus `s.address`) into `stored-verified.json`: unchanged `id`, `challenge_id`, and `message_id`, `status=verified`, `address=bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`, `signature_length=88`, `is_satisfied=1`, and non-null `signed_at`.
- **Second view**: click `View Ledger`. Account Details for `Bitcoin Native Segwit 1` shows `0.20000000 BTC`, Status `verified` and Script Type `Native SegWit (P2WPKH)`.
- **No wallets**: `helpers/verify emulator stop --device ledger`, then `helpers/verify emulator start --device ledger --seed empty --bridge`. Open `/accounts/verify/ledger` on the new drive URL it printed and click `Next`. The page shows `No wallets found` and `Back`. Still one Ledger account in the database.
- **Nano S Plus**: `emulator stop`, then `emulator start --device ledger --model nanosp --bridge`. On the new drive URL, Ledger, `Next`, `Select Bitcoin 1` inside the `0.15000000 BTC` card, `Yes, Continue`, `Next`, `Next`, `Prove Control`, then `emulator press`. It pages through the message on the device and confirms `Sign message`. The receipt shows `Ledger Verified!` and `0.15000000` BTC; the database has a second verified Ledger account on `m/49h/0h/0h`.

## Gotchas

- Every `emulator start` gets a new bridge with a new drive URL, in manual mode unless it asks for `--auto-approve`, and clears any prior fault or disconnect. Open the app at the URL that start printed; the old one no longer answers.
- Faults (`locked`, `wrong-app`, `bad-sig`) and `disconnect` stay active across reloads until `helpers/verify emulator fault --device ledger --mode ok` or a bridge restart. Set a fault before clicking the button that talks to the device; an APDU already on the device answers as before.
- After a mid-prompt disconnect, two `Retry` buttons appear (one in the `Ledger device disconnected` toast and one in the signing alert). Scope to the toast's `Retry` while it is visible, or use the alert's `Retry` if the toast dismissed.
- `press` and `reject` act on the prompt on screen, so click `Prove Control` first and run them while the page waits for the device. With no prompt they fail after 5 seconds instead of waiting.
- Known app findings: the rejection alert has a doubled word (`the the action`), a mid-prompt disconnect shows the generic `An unknown error occurred when connecting to your Ledger. Please try again.` alert, and a bad signature renders `Unknown error: Invalid signature`.
- `evidence begin` records the Ledger running at that moment. Steps that restart the device with another seed or model belong in the trace.
- The three accounts share the name `Bitcoin 1`. Pick by the balance in the card, never by position.
- `Retry` reloads the page. Find every button again after it.
