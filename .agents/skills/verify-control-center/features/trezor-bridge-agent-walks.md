# Trezor bridge manual prompt and auto-approve parity walks (agent-driven)

Agent-driven walks that exercise the Trezor Suite Desktop stand-in bridge on real prompting calls (`getPublicKey` with `showOnTrezor: true` and `signMessage`) across Safe 5 (`safe5`) and Safe 3 (`safe3`), verifying manual prompt controls and auto-approve parity against Ledger before Chunk 4 lands `add-trezor`.

## Sub-features

Proves: `trezor-manual-prompt`, `trezor-auto-approve-parity`

## How to get to it (user POV)

- `/test/hardware-wallets` directly on the bridge's `open:` drive URL. No menu links to it.

## Driving it with the browser

### Walk 1: Manual-mode prompt walk (`trezor-manual-prompt`)

Preconditions: for both `--trezor-model safe5` and `--trezor-model safe3`, launch a fresh run in manual mode (omit `--auto-approve`):

```bash
.agents/skills/verify-control-center/helpers/verify launch --emulator trezor --trezor-model safe5 --run <run-id>
.agents/skills/verify-control-center/helpers/verify seed --run <run-id>
.agents/skills/verify-control-center/helpers/verify doctor --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence start --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence begin trezor-bridge-agent-walks --run <run-id>
```

Steps (repeat for `safe5` and `safe3`):

- **Open drive URL**: open `<open-url>/test/hardware-wallets` in Chrome (with `--host-resolver-rules="MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND"`). Confirm `window.__bccVerifyTrezor` is defined and record all browser-context network requests (must have zero `trezor.io` / `*.trezor.io` requests).
- **Trigger `selectAccount` + `pick` + `press` (approve)**: from the drive page context, open a WebSocket to `ws://127.0.0.1:21335/connect-ws` (rewritten by the shim to `/__bcc_verify/trezor/connect-ws`), send `popup-handshake`, then send `iframe-call` with `{ "method": "selectAccount", "coin": "btc" }`.
  - Run `helpers/verify emulator status --device trezor --run <run-id>` and confirm `awaiting-pick=yes` and `mode=manual`.
  - Run `helpers/verify emulator pick --device trezor --account normal --index 0 --run <run-id>`.
  - Run `helpers/verify emulator status --device trezor --run <run-id>` and confirm the device shows a prompt (`screen=review` or `screen=confirm`).
  - Save a device screenshot with `helpers/verify emulator screenshot --device trezor --recipe trezor-bridge-agent-walks --step manual-pick-prompt --run <run-id>`.
  - Run `helpers/verify emulator press --device trezor --run <run-id>` and confirm it approves the prompt back to `screen=idle` and the WebSocket receives `{ "success": true }` with the expected `m/84'/0'/0'` plain `xpub`.
- **Trigger `signMessage` + `reject`**: send `iframe-call` with `{ "method": "signMessage", "path": "m/48'/0'/0'/2'/0/0", "message": "chunk3 manual reject" }`.
  - Confirm `emulator status --device trezor` shows the prompt screen.
  - Run `helpers/verify emulator reject --device trezor --run <run-id>` and confirm the device returns to `screen=idle`, the WebSocket receives `{ "success": false }` (`Failure_ActionCancelled`), and the bridge `/status` call log records `success: false`.
- **Evidence**: save `helpers/verify doctor --run <run-id> --save <attemptDir>`, a browser screenshot, device screenshots, and `trace.md` recording model, mode, screen transitions, call log entries, and zero `trezor.io` requests.

### Walk 2: Auto-approve parity check against Ledger (`trezor-auto-approve-parity`)

Preconditions: launch a run with `--emulator trezor --trezor-model safe5 --auto-approve`, seed, and pass `doctor`.

Steps:

- **Auto-approved prompt**: open `<open-url>/test/hardware-wallets`, confirm `emulator status --device trezor` shows `auto`, and trigger `iframe-call` `{ "method": "getPublicKey", "path": "m/84'/0'/0'", "showOnTrezor": true }` over the shimmed WebSocket.
  - Confirm the bridge auto-approves the on-device prompt without manual intervention, the WebSocket receives `{ "success": true }` with plain `xpub`, `xpubSegwit` (`zpub...`), and `displayablePublicKey`, and `emulator status` returns to `screen=idle` while still in `auto` mode.
- **Manual takeover latches to `manual` (matching Ledger bridge parity)**: trigger `iframe-call` `{ "method": "signMessage", "path": "m/84'/0'/0'/0/0", "message": "chunk3 parity latch" }` and immediately issue `helpers/verify emulator reject --device trezor --run <run-id>` (or `emulator press --device trezor`).
  - Confirm `helpers/verify emulator status --device trezor --run <run-id>` now reports `manual` (latched off `auto`, matching Ledger's bridge latch behavior) and the bridge `/status` call log reflects the outcome.
- **Evidence**: save `doctor --save <attemptDir>`, screenshots, and `trace.md` comparing the auto-approve and manual-latch transitions against Ledger's bridge contract, then run `evidence record trezor-bridge-agent-walks --status verified --run <run-id>` and `cleanup`.

## Gotchas

- Always connect via the bridge's `open:` drive URL; never open the raw Sentinel URL.
- In manual mode, `selectAccount` waits on the host picker first (`awaiting-pick=yes`) before prompting on the Trezor screen (`show_display: true`).
