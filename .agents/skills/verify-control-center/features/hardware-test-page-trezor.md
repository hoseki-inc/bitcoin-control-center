# Hardware wallet test page (Trezor)

A developer page reads the connected hardware wallet's details and prints them as JSON in a text box. This recipe drives the Trezor button against the run's emulated Trezor Safe 5 through the local Suite stand-in bridge.

## Sub-features

Proves: `trezor-details`, `trezor-error`

## How to get to it (user POV)

- `/test/hardware-wallets` directly. No menu links to it.

This recipe drives that route.

## Driving it with the browser

Preconditions: a run launched with `helpers/verify launch --emulator trezor --trezor-model safe5 --auto-approve`, seeded, doctor passing. Open the app at the `open:` URL launch printed (the bridge's drive URL), never the Sentinel URL: only the drive URL rewrites Connect 10's Suite Desktop WebSocket to the run's local stand-in.

Steps:

- **Fresh page**: open `/test/hardware-wallets` on the drive URL. Confirm `window.__bccVerifyTrezor` is defined, no request goes to `*.trezor.io`, and the heading `Hardware Wallet Test Page` shows the buttons `Show Trezor Device Details` and `Show Ledger Device Details` plus an empty text box.
- **Read Trezor details**: click `Show Trezor Device Details`. The box prints JSON with `"label": "Verify Trezor"`, `"model": "Safe 5"`, and `"internal_model": "T3T1"`.
- **Bridge and device side**: the bridge's `/status` call log records a successful `getFeatures` call, and `helpers/verify emulator status --device trezor` still shows `screen=idle` (reading device details asks nothing on the Trezor screen).
- **Trezor error (`trezor-error`)**: run `helpers/verify emulator fault --device trezor --mode suite-cancel`, confirm `helpers/verify doctor` fails while the fault is active, click `Show Trezor Device Details`, and confirm the text box prints `Unable to read Trezor device details. Please try again.`. Clear the fault with `helpers/verify emulator fault --device trezor --mode ok` and confirm `doctor` passes.
- **Evidence**: save screenshots of the JSON output and error state and record the attempt as verified.

## Gotchas

- Leave `Show Ledger Device Details` untouched in this recipe.
