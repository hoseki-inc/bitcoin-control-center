---
name: verify-control-center
description: Launch Bitcoin Control Center's web app, or the packaged macOS Electron app (--electron), on a fresh, seeded data folder with local fake Electrum and mempool servers, drive a feature the way a user does (your own browser, or CDP for Electron), and leave evidence in verify-output/. Also runs the automated macOS desktop smoke (smoke). Use to prove a change to Control Center, Sentinel or the desktop app works in the real app, or to walk the feature map in features/ before a release.
---

# Verify Control Center

Drives the standalone web app (Sentinel serving the built UI from one origin, as StartOS and Umbrel do), or with `--electron` the packaged macOS app over CDP. `smoke` runs a fixed end-to-end check of the packaged app. Each run gets its own scratch folder, data folder and free ports, so runs can sit side by side and never touch `pnpm dev` or its data. Runs belong to the checkout that launched them; another worktree never sees them. Sentinel talks only to local fakes of Electrum and mempool that serve a made-up chain and made-up prices.

Every command runs from the repository root through `.agents/skills/verify-control-center/helpers/verify`, written `helpers/verify` here. Pass `--run <id>` when this checkout has more than one run.

What to verify, and what each feature needs before it can be driven, is in [features/README.md](features/README.md) and [features/map.json](features/map.json).

## Launch

1. Install dependencies once: `corepack pnpm install`.
2. Start a run: `helpers/verify launch`. It builds the web app, starts the fakes and Sentinel, sets the fake mempool as the only price source with fallbacks off, and prints the run ID and URL. It returns once the app is usable. It can take a few minutes, so give it a 5-minute timeout or run it in the background. If it is interrupted, run cleanup: it stops whatever launch had started.
3. Seed it: `helpers/verify seed`. It adds `Verify Savings` (verified, 0.74999 BTC), the watch-only `Verify Watch Segwit` (1 BTC) and `Verify Watch Taproot` (0.05 BTC), and one January 2026 statement, `Verify Seed`; `tools/verify/chain.ts` has the chain behind them. Prices are made up ($1,000 on January 1, 2023 plus $1 a day, far below any real price), so a real-looking price means the app reached a real service.

4. Run the doctor. Drive only after it passes.

For journeys that need an empty app, such as onboarding, launch with `helpers/verify launch --fresh` and skip the seed. The doctor then expects no seed; accounts a journey adds are fine.

For features the map marks `ledger-emulator`, launch with `helpers/verify launch --emulator ledger` (`--help` lists models, seeds and `--auto-approve`). It also starts a Speculos Ledger and its bridge, and prints an `open:` URL: drive the app there, not at the Sentinel URL, because only the bridge's page reaches the Ledger. See Emulators.

For features the map marks `trezor-emulator`, launch with `helpers/verify launch --emulator trezor`. It starts the Trezor core emulator (default `safe5`, default seed `secondary`) and its local Suite stand-in bridge, and prints an `open:` URL: drive the app there, not at the Sentinel URL. See Emulators.

For features the map marks `desktop-web`, such as Electrum settings, launch with `helpers/verify launch --desktop`. Sentinel and the web app then run as the desktop app does, in your browser with no Electron shell, so features the map marks `electron` or `packaged` stay unreachable. `--desktop` combines with `--fresh`.

For features the map marks `electron` or `packaged` on macOS, launch the real packaged macOS app with `helpers/verify launch --electron`:

- It builds the app (or reuses one with `--app <path>`) and runs it with its own data folder, so it never touches your real desktop data.
- Desktop PINs are always enabled (`246813` by default, or unset with `--setup-pin-in-ui` so the first-run PIN setup UI is driven directly). On a `--setup-pin-in-ui` run, `seed` refuses until the PIN is set in the app; set `246813` there, then run `seed`. It also makes the fake mempool the only price source, which launch can't do before a PIN exists. With `--fresh --setup-pin-in-ui` the run stays fresh: `seed` refuses even after the PIN is set, so the price settings stay as the app left them and the doctor's `prices` check fails.
- Release checks are disabled by default; pass `--release-tag <tag>` (for example `v99.0.0_0`) to serve that tag from the local fake `/latest.json` endpoint.

For a repeatable end-to-end gate (for example on Electron bumps or desktop PRs), run `helpers/verify smoke`. It builds and drives the packaged macOS app through PIN setup, Home, desktop Settings, Tor, a statement PDF and a clean shutdown, and writes `smoke.json` and `report.md` to `verify-output/<run-id>/`. Read `smoke.json` for the result, not only the exit code.

Launching a run that is already up does nothing. Seeding a seeded run does nothing; a half-seeded run is refused: launch a new one.

PINs are off unless you launch with `--pin` (Umbrel rules) or `--electron` (desktop rules). With `--pin`, Sentinel uses Umbrel's PIN rules and launch sets the run's test PIN, `246813`. The browser starts signed out: enter that PIN to sign in. The helper commands sign in with it as their own tab, so a recipe that changes the PIN must change it back before the next helper command. Wrong PINs make every sign-in wait, the helper's included.

For features the map marks `fault`, make a fake fail on purpose: `helpers/verify fault electrum|mempool down|slow|error`. `down` refuses connections, `slow` holds every answer for five seconds, and `error` fails every request, though Electrum still answers keepalives so Sentinel stays connected. `ok` puts the fake right. The command returns once the fakes act on it. Put every fault right before the recipe ends: the doctor fails while one is on, and so does `ports` while a fake is down.

Strike accounts talk to a local fake of Strike's balances API. `helpers/verify strike set --main <btc> [--stack "<name>=<btc>"]...` sets what it reports (a run starts with 0.0125 BTC and no Stacks), and `strike revoke` / `strike restore` make it refuse or accept the API key. Any `Bearer` key works until `strike restore --key <key>`, which accepts only that key so a stale one gets 401. The app sees a change on its next Strike call: connecting, Refresh Balance, or the scheduled refresh. Coinbase, Kraken and Robinhood still call the real hosts.

Never verify against `pnpm dev` or `turbo`: turbo drops `DATA_DIR`, so Sentinel would open the developer's own `apps/api-sentinel/data`.

## Doctor

`helpers/verify doctor`. It is read-only, prints one PASS or FAIL per check, and exits 1 if any failed. Run it before driving, after each journey, and whenever something looks off. With `--save <attempt folder>` it also writes its output to that folder's next free `doctor-<n>.log`.

Each FAIL line is followed by a `fix:` line that says what to do. A FAIL in `fake coverage` means the journey may have shown an error the real services would not, so don't trust that journey's result until the fake is extended.

## Drive

For web runs (`launch`, `--desktop`, `--pin`), use your own browser tool on the URL launch printed, such as `http://127.0.0.1:61664`. In the Claude desktop app that is the built-in browser: open the URL with `preview_start`, read the page with `read_page` or `find`, act with `computer` or `form_input`, and capture with `computer` screenshots. If your harness has no browser, record each journey as unreachable with the reason `no browser in this harness`.

For `--electron` runs, drive the real Electron BrowserWindow over CDP at the `cdp` URL launch printed, with `playwright-core` from a script inside this checkout (a gitignored spot such as `verify-output/` resolves the package):

```js
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { noDefaults: true })
const page = browser.contexts().flatMap((context) => context.pages())[0]
await page.screenshot({ path: `${attempt}/01-step.png` })
writeFileSync(`${attempt}/01-step.aria.txt`, await page.locator('body').ariaSnapshot())
```

- Pass `noDefaults: true`. Without it Playwright takes over downloads, and Electron's downloads never reach the run's `downloads` folder.
- `browser.close()` only disconnects; the app keeps running for the next script.
- Launch turns off Chromium's background throttling for the window. Without that, a window another window covers stops drawing frames, its animations never finish, and a click waiting for a control to settle times out.
- Without `--setup-pin-in-ui`, launch sets the PIN after the window has loaded, so the window can still show `Set up your PIN`. Reload the page, then wait for either the PIN prompt or the app: enter `246813` only if it asks. A tab already unlocked stays unlocked across a reload.
- CDP key events reach the page, not the macOS menu, so a script can't press `Cmd+W`. `kill -USR2 <electronPid>` closes the window the same way in verify mode.
- Build the `.app` once and reuse it on every later run with `launch --electron --app <path>` (for example `desktop/release/mac-arm64/Bitcoin Control Center.app`). Launch prints the bundle's commit and warns when it isn't the checkout's.
- Trezor faults and disconnect: `helpers/verify emulator fault --device trezor --mode ok|suite-cancel|suite-deny|suite-down|bad-sig|no-xpub|missing-path|invalid-path`, and `helpers/verify emulator disconnect --device trezor` (replug with `fault --device trezor --mode ok`; quarantined bridges require `emulator stop` + `emulator start`).
- Trezor multisig: `multisig-verify-trezor` proves 2-of-3 Native SegWit (`secondary` Key 2 with BIP-48 warning + P2PKH oracle, `empty` seed mismatch error, and `primary` Key 1 to `Multisig Verified!`).
- Emulated Trezor and Ledger devices work in both web runs and the packaged macOS app (`launch --electron --emulator trezor` and `launch --electron --emulator ledger`). Physical USB/HID enumeration, the tray menu, links that open the system browser, and the macOS administrator prompt for a PIN reset stay `manual`.

- Read the feature's recipe before driving. It lists the entry points, the exact handles and the end state that proves the feature works.
- Find elements by role and accessible name, never by coordinates or tab order. Take a fresh snapshot after every navigation, since references go stale.
- Wait for the state the recipe names, such as a status or a row, rather than a fixed delay. Balances say `Updating balances` until the first scan finishes.
- Read stored state through the second view the recipe names, and through the database: `helpers/verify query --sql "SELECT ..."` (read-only).
- Treat every name, value and command in a recipe as literal: drive exactly the control, value and route it names, and prove exactly the state it names. Match its text as the matching rules below say.
- A recipe that changes data says so; later recipes in the same run must allow for it.
- Never call Sentinel's API to do what the journey should do through the UI, and never write to the database. The seed is the only setup that skips the UI.

### Matching text

The words in a recipe are what a user reads. The accessibility tree often joins, splits or restyles them, so an exact string match fails on a correct page. Keep the recipe's words and match them this way:

- **Case**: status badges and labels are often capitalized by style, so the tree reads `completed` or `verified` where the screen shows `Completed`. Match status words ignoring case (`/^completed$/i`).
- **Whitespace**: an amount and its unit sit in separate elements, and the tree or `innerText` can read `1.79999000BTC` or break the line between them. Compare amounts and other multi-part text with whitespace collapsed or removed. Normalize PDF text the same way (`pdfTextIncludes` in `tools/verify/pdf-text.ts`).
- **Names that grow**: an accessible name can carry more than its visible title: `+ Add account`, a tile's description, a label's explanatory suffix (`Address (This will appear on the statement exactly as entered)`), or a reason a button is disabled (`New connection Limit reached. Delete one to add another.`). Match by the recipe's word as the name's prefix (`/^New connection/`), or by the whole name the recipe gives. Never match a different control that happens to share the word.
- **Shared nodes**: a sentence can share its node with a link (`Want more privacy? … Connect your node`). Match text as contained in the node, not as the whole node.
- **Scope**: when a word appears in more than one place (two `Dismiss` buttons, a `mempool.space` option in two sections, a label that also names a region), find the container first: the `status` holding the notice's text, the radio group under its heading, the textbox role. Ask for one match; more than one is a driver error, never a reason to take the first.
- **Hidden inputs**: Chakra hides checkboxes and switches behind a visible control. Find the input by its label to read its state, and click the visible label to change it.

A tolerant match is still a match for the recipe's words. Never widen it until something else on the page satisfies it, and never drop a word the recipe names.

### Waiting for readiness

- Wait for the state the recipe names becoming true: the text showing, `aria-current="page"` set, `aria-pressed="true"`, a status word. A URL change or a click returning doesn't mean the page has settled.
- Wait on visible text, not on its container. Some containers have no size of their own (the notices' `output` element with role `status`), so a visibility wait on them times out while their text shows.
- Counts and lists render after navigation. Wait for the item the recipe names before counting.
- Saved values load after the page draws: a checked radio or a field's value can still show its default just after the heading appears. Wait for the value to match rather than reading it once.
- A step that may or may not appear (a PIN prompt after reload on an already unlocked tab) is a race: wait for whichever of the two states comes first and branch on it. Never assume one.
- Fixed delays only before screenshots, so the capture isn't a frame behind.

### Test ids

Prefer role and accessible name. Add a `data-testid` to the app only when a control has no stable role and name a user would recognize, such as a chart's bars, and say in the recipe why the name doesn't work. A test id supplements the user handle; it never replaces a control the user can name.

### Runs and isolation

Recipes on one run share its database, its fakes and its faults. `evidence begin` refuses while another recipe is open on the same run, so two drivers can't overlap on one run.

- Drive the recipes on a run one at a time, in one driver.
- Give recipes that turn a fault on, and those that need a pristine baseline (exact statement or account counts), a run each or put them before recipes that add data. A recipe's `Preconditions` say which.
- A recipe whose precondition is another recipe's result (`settings-electrum` after `notices-public-server`) runs on the same run, after that recipe verified. If it didn't, record the later one `unreachable`.
- When a recipe stops partway, the run's data is no longer the baseline. Later recipes that need the baseline go on a new run.

### Retries

- Pair settings-electrum-tor with settings-tor-dormant (`launch --electron --tor-dormant`) on separate runs. Preserve the first Tor outcome and input facts. Never clear tor-data to retry. A separate fresh control only diagnoses failure. Keep a failed first start failed, and mark dual failure unresolved. Never infer network blockage from a timeout.

- One retry per recipe: a first attempt and one more, to tell a flake from a failure. `evidence begin` refuses a third recorded attempt on a run. Fix the cause and try again on a new run, which counts as a new attempt in the results.
- A pass after a failed first attempt is reported as `Verified on retry (flaky)`, with the earlier failure, until the cause is fixed. Never leave a failed attempt out of the totals.
- Abandon only an attempt that is open. Once recorded, an attempt stays.
- Keep every attempt's evidence. Save each doctor run with `helpers/verify doctor --save <attempt folder>`, which writes the next free `doctor-<n>.log`, so a recovery doctor never replaces the failed one. Put faults right before the recovery doctor, and say in the trace that you did.

## Evidence

Evidence goes in `verify-output/<run-id>/`, which git ignores.

Evidence is recorded per recipe, the recipe file name without `.md` (`statements` for `statements.md`). A journey without a recipe can't be recorded: write its recipe and its map entry first.

1. Before the first recipe: `helpers/verify evidence start`. It records the commit, baseline, URL and versions. It refuses a run whose folder holds a smoke report (`smoke.json`): launch a new run ID for recipes.
2. Before driving a recipe: `helpers/verify evidence begin <recipe>`. It needs the run to be live and still running the code it launched with, checks the recipe, saves what the recipe proves and the run's emulator (model, seed, pinned firmware, bridge mode) at that moment, opens a new, empty attempt folder, `verify-output/<run-id>/<recipe>/attempt-<n>/`, and prints its path. Save this attempt's evidence there, and nowhere else:
   - `trace.md`: one line per step, in order: the action, the handle used, and what the page showed afterwards.
   - `NN-<step>.jpg` (or `.png`): a screenshot of the state after each key action, with the app header visible where the page allows. In the Claude desktop app the screenshot result names the saved image file; copy it here with its own extension.
   - `NN-<step>.aria.txt`: the accessibility snapshot (`read_page` output) of the same state.
   - `stored.json`: the `helpers/verify query` output that proves the side effect was stored.
3. Record the outcome: `helpers/verify evidence record <recipe> --status verified|failed|unreachable [--reason "<text>"]`. It closes the recipe's open attempt. The feature and the sub-features it proves come from what `begin` saved, not from you, so editing the map mid-attempt changes nothing. A verified outcome needs `trace.md` and a screenshot in that attempt's folder. A verified outcome also needs the same live Sentinel the attempt began on, still running the code it launched with; after a crash, a relaunch or a code edit, record it as `failed` or abandon it. One attempt per recipe is open at a time: to give one up without a result, run `helpers/verify evidence abandon <recipe>`, which keeps the recipe's earlier result in the report, then `begin` again. The report shows each recipe's latest outcome and keeps older attempts' folders. A broken step is `failed` with what broke; a missing precondition is `unreachable` with that precondition. The reason is required for both.

`report.md` is the record of what was verified. The map never claims it.

Proof standards:

- Exercise the real user path. No internal setters, test-only routes, direct API calls or database writes.
- Capture the action and the resulting state, not only the final screen.
- Verify the side effect: a row in the database and a second view in the app, alongside what the screen showed.
- Mocks only at boundaries production already isolates: Electrum and mempool are fakes, nothing inside Sentinel or the UI is.
- Never weaken a journey to make it pass. A missing precondition makes the journey unreachable, and the reason goes in that recipe's `Gotchas`.
- Do not report an entry point as verified through a different one.

## Cleanup

`helpers/verify cleanup`. It stops every process launch recorded, only while it is still that process, removes every Docker container recorded for the run on the daemon that started it, copies the run's logs to `verify-output/<run-id>/logs/`, and deletes the scratch folder. On `--electron` runs it signals the Electron leader with `SIGTERM` first so `before-quit` stops Sentinel and Tor cleanly before escalating. It never kills by name or port, never removes a container it didn't record, and never deletes anything in `verify-output/`. Run it after every run, failed and interrupted ones included.

Cleanup exits 1 and keeps the scratch folder while any recorded container isn't confirmed gone: Docker is down, `docker rm` failed, or the recorded Docker endpoint now reaches another daemon, as after switching between Colima and Docker Desktop. The error names the daemon and context to go back to. Fix that and run cleanup again; it retries only what is left. It also exits 1 and keeps the folder when `containers.json` or `processes.json` does not parse, rather than forget what they list: stop those processes and containers by hand, then delete the folder. A `run.json` that does not parse, or names another run, doesn't stop cleanup when `processes.json` is there; without it nothing says which processes the run started, so cleanup removes what it can, exits 1 and keeps the folder. It also keeps any container whose `containers.json` and `run.json` records name different daemons, and never asks either daemon to remove it: fix the records by hand.

If the daemon that started a container is gone for good, for example after resetting Docker Desktop or `colima delete`, cleanup keeps failing: it can't confirm the container is gone. Its containers went with that daemon, so once you are sure the daemon no longer exists, delete the run folder the error names by hand.

## Helpers

`helpers/verify <command> [args]` runs `tools/verify/<command>.ts` with tsx from the repository root.

Run `helpers/verify <command> --help` for a command's flags. The commands are `launch`, `seed`, `doctor`, `query`, `fault`, `strike`, `evidence`, `cleanup`, `smoke`, `tor-history`, `emulator` and `round`.

The seed data and fakes live in `tools/verify/chain.ts` and `tools/verify/fakes.ts`.

## Emulators

`emulator start --device ledger` runs Ledger's unmodified Speculos emulator in Docker with a pinned Bitcoin app. The first start per model builds that app, which takes a little longer. Seeds are the public test mnemonics in `tools/verify/emulator-seeds.ts`. One Ledger per run.

- `press` with no `--button` carries the prompt on screen through to approval, dismissing the Flex's result screen, and prints the screen it left: idle, or a prompt that came next, which it leaves alone. `reject` does the same to a rejection, which the app sees as `0x6985`. Both wait up to 5 seconds for a prompt and fail when none appears, so neither arms a decision for a later prompt. Both refuse a Ledger whose container isn't running on its daemon.
- `--button` presses one control: `left`, `right` or `both` on a Nano S Plus; `next`, `approve` or `dismiss` on a Flex.
- A screen the driver doesn't know, before or after the decision, stops it once a few seconds pass without a known screen, and the screen is saved to the run's `logs/`.
- `screenshot` writes into the recipe's open attempt (`--recipe`, or the only open one), or into `verify-output/<run-id>/` when none is open.

### Reaching the Ledger from the app

`launch --emulator ledger`, or `emulator start --bridge` on a launched run, also starts the run's Ledger bridge. Its page, the `open:` URL, serves Control Center from the run's Sentinel unchanged except that each HTML page loads a WebHID shim, so `navigator.hid` in any browser finds one Ledger, the emulator. Each `emulator start` gets a new bridge and a new URL.

- The bridge sends the app's requests to the device one at a time. The newest page that opens the Ledger owns it; an older tab's requests fail as an unplugged device would.
- Once a bridge runs, `press`, `reject` and `screenshot` go through it, so two commands, or a command and auto-approve, never press at once.
- Manual is the default: a prompt waits on the device until you `press` or `reject`, for up to 10 minutes. With `--auto-approve`, the bridge approves every prompt itself; the first `press` or `reject` turns that off until the bridge restarts (each `emulator start` starts a new bridge in the mode it asks for). `status` and the evidence record show the mode.
- The bridge's own commands need the token in the run folder. The Speculos API itself has no token: Docker publishes it on loopback, so any process on this machine can drive the device.

### Ledger failures, disconnect and quarantine

- `emulator fault --device ledger --mode locked|wrong-app|bad-sig` makes the device answer as locked, as running the wrong app, or with a bad signature. A fault stays on across reloads until `--mode ok` or a bridge restart.
- `emulator disconnect --device ledger` unplugs the device as far as the app can tell: open pages see it go, and requests in flight fail. The drive URL stays the same. Replug with `emulator fault --device ledger --mode ok`.
- If a continuation is lost, an abandoned prompt leaves an unreadable/unknown screen past grace, or Speculos fails upstream, the bridge quarantines the device and refuses everything. Only a restart clears it: `emulator stop --device ledger`, then `emulator start --device ledger --bridge`, and open the new drive URL. The doctor fails while any fault, detach or quarantine is on, and says how to clear it.

### Trezor emulator

`emulator start --device trezor` runs Trezor's official, unmodified emulator (default model `safe5`, default seed `secondary`, which is Key 2 of the 2-of-3 multisig). With `--bridge` it also starts a local stand-in for Trezor Suite Desktop that the app connects to; it fakes only Suite's transport and account picker, while the real firmware handles `getFeatures`, `getPublicKey` and `signMessage`.

- `press` carries the prompt on screen through to completion and `reject` refuses it. Both stop with a diagnostic screenshot on any screen they don't recognize, rather than guess.
- `--button` sends one control: `yes`, `no`, `info`, `next`, `back` or `middle`.
- `emulator pick --device trezor --account normal|segwit|legacy [--index <n>]`, or `--cancel`, answers a waiting account pick in manual mode. With `--auto-approve` the bridge picks `normal` index 0 itself.
- `emulator takeover --device trezor` switches an auto-approving bridge to manual, so later prompts wait for `press` or `reject`.
- `emulator fault --device trezor --mode <mode>` and `emulator disconnect --device trezor` work as they do for Ledger; `--help` lists the modes.

Coldcard's runner comes in a later change; until then it exits 1 saying so.

## Returning Tor profiles on macOS

Run these scripted checks on an unlocked Mac with a packaged candidate. Each creates its own disposable profile and keeps the local fakes running across two clean app exits. They run separately from the feature map because a recorded recipe requires one live Sentinel throughout. Keep the fresh and dormant Settings pair in every full round.

- Weekly, run `helpers/verify tor-history --app "<candidate.app>"`. After the first exit the helper leaves Tor awake and fetches a microdescriptor consensus from Tor Project CollecTor for 48 hours ago. On HTTP 404 it tries 49 then 50 hours ago. The consensus must be more than 24 hours past its valid-until time. It removes only the archive annotation. Check `archive.json` and `current.json` for the input age in milliseconds and the current replacement. An unavailable archive leaves this check incomplete.
- For release rehearsal, verify the previous published Mac installer against its published checksum, copy the app out and verify the signature with `codesign --verify --deep --strict "<previous.app>"`. Run `helpers/verify tor-history --previous "<previous.app>" --app "<candidate.app>"`. The old app must support verify mode. The helper checks distinct source commits, sets dormancy in the stopped profile and starts the candidate on those files.

Both checks seed the test PIN, direct fake connection, accounts and statement once. On return, require PIN unlock, the saved statement in the UI, matching database records and the active fake. Each launch starts Tor from New connection in Settings and requires attempt one ready with SOCKS bound. Only Tor and the weekly archive fetch need external access. Review both sets of bundle, stored and Tor evidence, screenshots, doctor and shutdown logs under `verify-output/<run-id>/`. Only a successful exit after cleanup passes. Keep failed runs for diagnosis.

## Full verification round

Runs every gate and every mapped recipe from one command. It needs Docker running (for the emulators), Google Chrome, and an unlocked macOS session (so `desktop-shell` can hide and restore the window); a full round refuses up front with exit 2 while the display is locked.

```bash
.agents/skills/verify-control-center/helpers/verify round --prefix <fresh-prefix> --out <fresh-empty-output-dir>
```

- It runs the six clean gates (format, lint, types, routes test, tests), the `tools/verify` suite three times (once under CPU load), the live emulator suites, the macOS build, and every mapped recipe on its own fresh run in parallel lanes, then audits cleanup and the tree stamp. The report is `parity.md` and `round-summary.json` in `--out`.
- Exit 0 means a full, complete PASS and nothing else. Exit 1 means a failed or crashed round, including a full round with missing coverage. Exit 2 means a usage error or a partial run (`--only`, `--skip-gates`, `--allow-partial`), which is never a release sign-off.
- `round --help` lists the other flags, such as `--require-no-prod-diff` and `--compare`.
