# Trezor bridge auto-approve parity walk (agent-driven)

Agent-driven walk that verifies Trezor auto-approve and deterministic manual takeover parity against Ledger's bridge contract (`tools/verify/round-drivers/recipes-ledger.ts` `runManualExercise` and `tools/verify/emulators/ledger-bridge.test.ts` idle zero-tap press and manual takeover tests).

## Sub-features

Proves: `trezor-auto-approve-parity`

## How to get to it (user POV)

- `/test/hardware-wallets` directly on the bridge's `open:` drive URL. No menu links to it.

## Driving it with the browser

Preconditions: launch a fresh Safe 5 run with `--auto-approve`, seed it, verify `doctor`, and open an evidence attempt before the first action:

```bash
.agents/skills/verify-control-center/helpers/verify launch --emulator trezor --trezor-model safe5 --auto-approve --run <run-id>
.agents/skills/verify-control-center/helpers/verify seed --run <run-id>
.agents/skills/verify-control-center/helpers/verify doctor --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence start --run <run-id>
.agents/skills/verify-control-center/helpers/verify evidence begin trezor-auto-approve-parity --run <run-id>
```

Steps:

- **Idle `press` and `reject` preserve `auto` (Ledger parity: `recipes-ledger.ts` `runManualExercise` lines 1025–1036)**:
  - Run `helpers/verify emulator status --device trezor --run <run-id>` and confirm `screen=idle` and `auto`.
  - Run `helpers/verify emulator press --device trezor --run <run-id>` and `helpers/verify emulator reject --device trezor --run <run-id>` while idle. Confirm both exit `1` promptly with `no active prompt` and `emulator status --device trezor --run <run-id>` still reports `auto`.
- **Open drive URL & handshake**: open `<open-url>/test/hardware-wallets` in a fresh Chrome context launched with `--host-resolver-rules="MAP trezor.io ~NOTFOUND, MAP *.trezor.io ~NOTFOUND"` and a `context.on('request')` observer attached before creating the page. Confirm `window.__bccVerifyTrezor` is defined, open a WebSocket to `ws://127.0.0.1:21335/connect-ws`, and send:
  ```json
  { "id": "1", "type": "popup-handshake" }
  ```
  Confirm `{ "id": "1", "success": true }`.
- **Auto-approve completes a prompting call (Ledger parity: `recipes-ledger.ts` `runManualExercise` lines 1038–1047)**: send:
  ```json
  {
    "id": "2",
    "type": "iframe-call",
    "payload": { "method": "getPublicKey", "path": "m/84'/0'/0'", "coin": "btc", "showOnTrezor": true }
  }
  ```
  Confirm the bridge auto-approves the on-device prompt with no manual command, the WebSocket receives `{ "id": "2", "success": true }` with plain `xpub`, `xpubSegwit` (`zpub...`), and matching `displayablePublicKey`, and `emulator status --device trezor --run <run-id>` shows `screen=idle` while still in `auto` mode.
- **Deterministic manual takeover**: Ledger's `recipes-ledger.ts` (`runManualExercise` lines 1073–1114) queues `emulator reject` before the signing call and asserts that the first real manual reject latches `manual`. By design, the Trezor bridge answers `no active prompt` at once when no call is in flight (rather than waiting 5 s for a prompt to appear as Ledger does), so a pre-queued Trezor reject never waits for the prompt; the auto-to-manual latch on a real mid-drive press/reject is therefore proven in unit tests (`trezor-bridge.test.ts`, mirroring `ledger-bridge.test.ts` "lets a manual reject during an auto drive win"), while this live walk latches `manual` explicitly via `takeover` and then proves manual waiting, rejection, and approval:
  - Run `helpers/verify emulator takeover --device trezor --run <run-id>` and confirm `emulator status --device trezor --run <run-id>` now reports `manual`.
  - Send a rejecting `signMessage`:
    ```json
    {
      "id": "3",
      "type": "iframe-call",
      "payload": { "method": "signMessage", "path": "m/84'/0'/0'/0/0", "message": "chunk3 parity reject" }
    }
    ```
    Confirm the prompt waits on screen (`emulator status` shows `screen=review` or `screen=confirm`, `call=signMessage`, `manual`). Save a device screenshot (`emulator screenshot --device trezor --recipe trezor-auto-approve-parity --step takeover-reject-prompt --run <run-id>`). Run `helpers/verify emulator reject --device trezor --run <run-id>` and confirm the device returns to `screen=idle`, the WebSocket receives `{ "id": "3", "success": false }` (`Failure_ActionCancelled`), and mode stays `manual`.
  - Send an approving `signMessage`:
    ```json
    {
      "id": "4",
      "type": "iframe-call",
      "payload": { "method": "signMessage", "path": "m/84'/0'/0'/0/0", "message": "chunk3 parity approve" }
    }
    ```
    Confirm the prompt waits on screen in `manual` mode. Run `helpers/verify emulator press --device trezor --run <run-id>` and confirm the device returns to `screen=idle`, the WebSocket receives `{ "id": "4", "success": true }` with `address` and `signature`, and mode stays `manual`.
- **Evidence & cleanup**: confirm zero `trezor.io` / `*.trezor.io` requests across the browser context, save a browser screenshot and `helpers/verify doctor --run <run-id> --save <attemptDir>`, write `trace.md`, record the outcome with `helpers/verify evidence record trezor-auto-approve-parity --status verified --run <run-id>`, and finish with `helpers/verify cleanup --run <run-id>`.

## Gotchas

- Do not try to race auto-approval with the CLI `reject` helper: Safe 5 auto-approves `signMessage` in ~300 ms, faster than CLI process startup. Use `emulator takeover --device trezor` to latch `manual` deterministically, then verify both `reject` and `press` on waiting prompts.
- Always open an evidence attempt (`evidence start` + `evidence begin trezor-auto-approve-parity`) before the first action and record it before cleanup.
