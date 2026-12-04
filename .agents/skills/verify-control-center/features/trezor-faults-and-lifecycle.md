# Trezor Faults, Quarantine & Lifecycle Exercises (Agent)

Drives the remaining Trezor fault modes (`suite-deny`, `suite-down`, `no-xpub`, `missing-path`, `invalid-path`), quarantine behavior, and the three lifecycle exercises (`manual-trezor`, `killed-trezor-bridge`, `trezor-quarantine-cleanup`) over raw CDP.

## Sub-features

Proves: `suite-deny`, `suite-down`, `missing-xpub`, `missing-path`, `invalid-path`, `quarantine`, `manual-trezor`, `killed-trezor-bridge`, `trezor-quarantine-cleanup`

## How to get to it (user POV)

- Run launched with `helpers/verify launch --emulator trezor --trezor-model safe5` and seeded (`helpers/verify seed`).
- `/accounts/verify/trezor` and `/accounts/:claimId/signing` at the bridge's `open:` URL.

## Driving it with the browser

1. **Suite deny (`suite-deny`):** Run `helpers/verify emulator fault --device trezor --mode suite-deny --run <runId>`, confirm `helpers/verify doctor` fails, trigger Trezor connect or signing, and confirm the UI shows `The request was declined in Trezor Suite.`. Clear with `--mode ok` and confirm `doctor` passes.
2. **Suite down (`suite-down`):** Run `helpers/verify emulator fault --device trezor --mode suite-down --run <runId>`, trigger Trezor connect or signing, and confirm the UI shows `Allow pop-ups for this site to open Trezor Suite.`. Clear with `--mode ok`.
3. **Missing xpub (`no-xpub`):** Run `helpers/verify emulator fault --device trezor --mode no-xpub --run <runId>`, advance through `/accounts/verify/trezor`, pick `--account normal`, approve xpub on-device, and confirm Control Center shows `Trezor Suite did not return the account's extended public key.`. Clear with `--mode ok`.
4. **Missing & invalid path (`missing-path`, `invalid-path`):** Repeat step 3 with `--mode missing-path` (confirm `Derivation path was missing`) and `--mode invalid-path` (confirm `Invalid derivation path: not/a/valid/path`). Clear with `--mode ok`.
5. **Lifecycle exercises (`manual-trezor`, `killed-trezor-bridge`, `quarantine`, `trezor-quarantine-cleanup`):**
   - `manual-trezor`: drive a full manual prompt approve and reject via `helpers/verify emulator status` / `press` / `reject`.
   - `killed-trezor-bridge`: terminate the bridge process, confirm `helpers/verify emulator status` and `helpers/verify doctor` report the dead bridge, and confirm `helpers/verify cleanup` removes the container and run directory cleanly.
   - `quarantine` & `trezor-quarantine-cleanup`: on a fresh manual Trezor run, advance to `Prove Control` and click it so `signMessage` is in flight on the device (`helpers/verify emulator status --device trezor --run <runId>` shows `screen=review` and `call=signMessage`). Freeze the Trezor container with `docker pause <container>` (from `emulator status`; Docker still reports `.State.Running=true` and keeps the in-flight sign socket open), then run `helpers/verify emulator disconnect --device trezor --run <runId>`: `api.cancel()` times out and quarantines the bridge (`quarantine=cancel-failed(gen 2)`). Confirm `emulator status` shows `quarantine=cancel-failed(gen 2)`, `helpers/verify doctor --run <runId>` exits non-zero naming quarantine, `helpers/verify emulator fault --device trezor --mode ok --run <runId>` is refused with HTTP 409, and `helpers/verify emulator stop --device trezor --run <runId>` followed by `helpers/verify emulator start --device trezor --model safe5 --bridge --run <runId>` (or `helpers/verify cleanup --run <runId>`) removes the paused container and recovers cleanly with `doctor` passing.
6. Record evidence (`helpers/verify evidence record trezor-faults-and-lifecycle --status verified --run <runId>`).

## Gotchas

- Always clear active faults with `helpers/verify emulator fault --device trezor --mode ok` before running the final `doctor` check.
