# Packaged App — Parallel Trezor Runs with Port 21335 Holder (Agent)

Proves two packaged macOS Electron runs with distinct Trezor seeds run in parallel through their own per-run SOCKS5 proxies while a real `127.0.0.1:21335` listener stays up and receives zero connections.

## Sub-features

Proves: `parallel-21335-holder`

## How to get to it (user POV)

- One prebuilt packaged macOS app bundle (`./desktop/build.sh --mac-dir`, producing `desktop/release/mac-arm64/Bitcoin Control Center.app`) shared via `--app` by two packaged runs launched concurrently with `helpers/verify launch --electron --app "desktop/release/mac-arm64/Bitcoin Control Center.app" --emulator trezor --trezor-model safe5` using `--emulator-seed secondary` and `--emulator-seed primary`.
- A separate TCP listener bound on `127.0.0.1:21335` standing in for Trezor Suite Desktop.

## Driving it with the browser

1. Build the packaged macOS app bundle once beforehand (`./desktop/build.sh --mac-dir`) if `desktop/release/mac-arm64/Bitcoin Control Center.app` is not already built, and start a local TCP listener on `127.0.0.1:21335` that counts incoming connections and keep it running throughout the walk.
2. Launch two packaged Trezor runs in parallel using the prebuilt bundle via `--app` (omitting `--app` triggers concurrent rebuilds in the same checkout):
   - Run A: `helpers/verify launch --electron --app "desktop/release/mac-arm64/Bitcoin Control Center.app" --emulator trezor --trezor-model safe5 --emulator-seed secondary --run <runA>`
   - Run B: `helpers/verify launch --electron --app "desktop/release/mac-arm64/Bitcoin Control Center.app" --emulator trezor --trezor-model safe5 --emulator-seed primary --run <runB>`
3. Seed both runs, run `helpers/verify doctor` on both, and start evidence (`helpers/verify evidence start` + `helpers/verify evidence begin desktop-trezor`) on Run A.
4. Over raw CDP on both Electron windows, verify `fetch('http://127.0.0.1:21335/__bcc_verify/proxy-nonce')` returns Run A's `proxyNonce` in Run A and Run B's `proxyNonce` in Run B (distinct nonces).
5. In both runs simultaneously, open `/accounts/verify/trezor`, pick `--account normal`, approve xpub on-device, and confirm Run A shows `0.12000000 BTC` (`secondary` seed) while Run B shows `0.20000000 BTC` (`primary` seed).
6. Confirm the `127.0.0.1:21335` decoy listener received `0` connections throughout both runs and stays up untouched.
7. Record evidence (`helpers/verify evidence record desktop-trezor --status verified --run <runA>`) and clean up both runs.

## Gotchas

- Requires an unlocked macOS GUI session and a built packaged app (`./desktop/build.sh`).
- Do not kill or disturb any existing process listening on `127.0.0.1:21335`; if one is already bound, observe that it remains untouched rather than taking its port.
