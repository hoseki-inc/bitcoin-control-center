# Trezor Faults, Quarantine & Lifecycle Exercises (Agent)

Drives the remaining Trezor fault modes (`suite-deny`, `suite-down`, `no-xpub`, `missing-path`, `invalid-path`), quarantine behavior, and the three lifecycle exercises (`manual-trezor`, `killed-trezor-bridge`, `trezor-quarantine-cleanup`) over raw CDP.

## Sub-features

Proves: `suite-deny`, `missing-xpub`, `invalid-path`

## How to get to it (user POV)

- Run launched with `helpers/verify launch --emulator trezor --trezor-model safe5` and seeded (`helpers/verify seed`).
- `/accounts/verify/trezor` and `/accounts/:claimId/signing` at the bridge's `open:` URL.

## Driving it with the browser

1. **Suite deny (`suite-deny`):** Run `helpers/verify emulator fault --device trezor --mode suite-deny --run <runId>`, confirm `helpers/verify doctor` fails, trigger Trezor connect or signing, and confirm the UI shows `The request was declined in Trezor Suite.`. Clear with `--mode ok` and confirm `doctor` passes.
2. **Suite down (`suite-down`):** Run `helpers/verify emulator fault --device trezor --mode suite-down --run <runId>`, trigger Trezor connect or signing, and confirm the UI shows `Allow pop-ups for this site to open Trezor Suite.`. Clear with `--mode ok`.
3. **Missing xpub (`no-xpub`):** Run `helpers/verify emulator fault --device trezor --mode no-xpub --run <runId>`, advance through `/accounts/verify/trezor`, pick `--account normal`, approve xpub on-device, and confirm Control Center surfaces the missing extended public key error. Clear with `--mode ok`.
4. **Missing & invalid path (`missing-path`, `invalid-path`):** Repeat step 3 with `--mode missing-path` and `--mode invalid-path`, confirming Control Center surfaces the invalid/missing derivation path error in both cases. Clear with `--mode ok`.
5. **Lifecycle exercises (`manual-trezor`, `killed-trezor-bridge`, `trezor-quarantine-cleanup`):**
   - `manual-trezor`: drive a full manual prompt approve and reject via `helpers/verify emulator status` / `press` / `reject`.
   - `killed-trezor-bridge`: terminate the bridge process, confirm `helpers/verify emulator status` and `helpers/verify doctor` report the dead bridge, and confirm `helpers/verify cleanup` removes the container and run directory cleanly.
   - `trezor-quarantine-cleanup`: when a bridge is quarantined (`quarantine != none`), confirm `helpers/verify doctor` fails, `emulator fault --mode ok` is refused, and `emulator stop` + `emulator start` (or `cleanup`) recovers cleanly.
6. Record evidence (`helpers/verify evidence record trezor-faults-and-lifecycle --status verified --run <runId>`).

## Gotchas

- Always clear active faults with `helpers/verify emulator fault --device trezor --mode ok` before running the final `doctor` check.
