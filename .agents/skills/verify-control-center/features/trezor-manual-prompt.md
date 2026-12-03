# Trezor bridge manual-mode prompt walk (agent-driven)

Agent-driven walk that exercises the Trezor Suite Desktop stand-in bridge in manual mode across prompting calls (`selectAccount` with `show_display: true` and `signMessage`) on Safe 5 (`safe5`) and Safe 3 (`safe3`), verifying host-side account picking, manual prompt approval, and manual prompt rejection before Chunk 4 lands `add-trezor`.

## Sub-features

Proves: `trezor-manual-prompt`

## How to get to it (user POV)

- `/test/hardware-wallets` directly on the bridge's `open:` drive URL. No menu links to it.

## Driving it with the browser

Preconditions: for each model (`safe5` and `safe3`), launch a fresh run in manual mode (omit `--auto-approve`), seed it, verify `doctor`, and open an evidence attempt before the first browser or device action:

```bash
.agents/skills/verify-control-center/helpers/verify launch --emulator trezor --trezor-model safe5 --run <run-id>
.agents/skills/verify-control-center/helpers/verify seed --run <run-id>
.agents/skills/verify-control-center/helpers/verify doctor --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence start --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence begin trezor-manual-prompt --run <run-id>
```

Steps (repeat on a fresh run for `safe3` with `--trezor-model safe3`):

- **Open drive URL**: open `<open-url>/test/hardware-wallets` in a fresh Chrome context launched with `--host-resolver-rules="MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND"`. Attach a `context.on('request')` observer before creating the page so popup traffic is also captured. Confirm `window.__bccVerifyTrezor` is defined.
- **Handshake**: from the drive page context, open a WebSocket to `ws://127.0.0.1:21335/connect-ws` (rewritten by the shim to same-origin `/__bcc_verify/trezor/connect-ws`) and send:
  ```json
  { "id": "1", "type": "popup-handshake" }
  ```
  Confirm the reply is `{ "id": "1", "success": true }`.
- **Trigger `selectAccount` + `pick` + `press` (approve)**: send:
  ```json
  { "id": "2", "type": "iframe-call", "payload": { "method": "selectAccount", "coin": "btc" } }
  ```
  - Run `helpers/verify emulator status --device trezor --run <run-id>` and confirm `awaiting-pick=yes` and `manual`.
  - Run `helpers/verify emulator pick --device trezor --account normal --index 0 --run <run-id>`.
  - Run `helpers/verify emulator status --device trezor --run <run-id>` and confirm the device shows a prompt (`screen=review` or `screen=confirm`).
  - Save a device screenshot with `helpers/verify emulator screenshot --device trezor --recipe trezor-manual-prompt --step manual-pick-prompt --run <run-id>`.
  - Run `helpers/verify emulator press --device trezor --run <run-id>` and confirm it approves the prompt back to `screen=idle` and the WebSocket receives `{ "id": "2", "success": true }` with the script-specific extended public key serialization that `selectAccount` returns for native SegWit (`zpub...` at `m/84'/0'/0'`, matching `EMULATOR_SECONDARY.accounts.nativeSegwit.xpub` re-encoded as `zpub`).
- **Trigger `signMessage` + `reject`**: send:
  ```json
  {
    "id": "3",
    "type": "iframe-call",
    "payload": { "method": "signMessage", "path": "m/48'/0'/0'/2'/0/0", "message": "chunk3 manual reject" }
  }
  ```
  - Confirm `emulator status --device trezor --run <run-id>` shows the prompt screen.
  - Run `helpers/verify emulator reject --device trezor --run <run-id>` and confirm the device returns to `screen=idle`, the WebSocket receives `{ "id": "3", "success": false }` (`Failure_ActionCancelled`), and the bridge `/status` call log records `success: false`.
- **Evidence & cleanup**: confirm zero `trezor.io` / `*.trezor.io` requests across the browser context, save a browser screenshot and `helpers/verify doctor --run <run-id> --save <attemptDir>`, write `trace.md`, record the outcome with `helpers/verify evidence record trezor-manual-prompt --status verified --run <run-id>`, and finish with `helpers/verify cleanup --run <run-id>`.

## Gotchas

- Always connect via the bridge's `open:` drive URL; never open the raw Sentinel URL.
- In manual mode, `selectAccount` waits on the host picker first (`awaiting-pick=yes`) before prompting on the Trezor screen (`show_display: true`).
