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
3. Seed it: `helpers/verify seed`. Through Sentinel's API it adds:
   - `Verify Savings`, verified by signing its ownership challenge with a public test key. Holds 0.74999 BTC.
   - `Verify Watch Segwit`, watch-only, 1 BTC.
   - `Verify Watch Taproot`, watch-only, 0.05 BTC.
   - One completed statement for January 2026, named `Verify Seed`.

   The seeded chain has `Verify Savings` deposits on 2026-01-10 (0.5 BTC) and 2026-02-05 (0.25 BTC), a payment on 2026-03-01 (0.1 BTC out, 0.39999 BTC change) and a deposit on 2026-04-15 (0.1 BTC). Prices are made up: $1,000 on January 1, 2023 plus $1 a day, far below any real price, so a real-looking price means the app reached a real service.

4. Run the doctor. Drive only after it passes.

For journeys that need an empty app, such as onboarding, launch with `helpers/verify launch --fresh` and skip the seed. The doctor then expects no seed; accounts a journey adds are fine.

For features the map marks `ledger-emulator`, launch with `helpers/verify launch --emulator ledger [--ledger-model flex|nanosp|nanox|stax] [--emulator-seed primary|secondary|empty] [--auto-approve]`. It also starts a Speculos Ledger and its bridge, and prints an `open:` URL: drive the app there, not at the Sentinel URL, because only the bridge's page reaches the Ledger. See Emulators.

For features the map marks `trezor-emulator`, launch with `helpers/verify launch --emulator trezor [--trezor-model safe5|safe3|modelt|safe3-t2b1|safe7|one] [--emulator-seed primary|secondary|empty] [--auto-approve]`. It starts the Trezor core emulator (default `safe5`, default seed `secondary`) and its local Suite stand-in bridge, and prints an `open:` URL: drive the app there, not at the Sentinel URL. See Emulators.

For features the map marks `desktop-web`, such as Electrum settings, launch with `helpers/verify launch --desktop`. Sentinel and the web app then run as the desktop app does, in your browser with no Electron shell, so features the map marks `electron` or `packaged` stay unreachable. `--desktop` combines with `--fresh`.

For features the map marks `electron` or `packaged` on macOS, launch the real packaged macOS app with `helpers/verify launch --electron`:

- Builds the unsigned ad-hoc macOS app via `./desktop/build.sh --mac-dir` (reusing `desktop/node_modules` when `package-lock.json` is unchanged), or reuses a prebuilt bundle via `--app <path>`.
- Copies `Bitcoin Control Center.app` into the run's scratch folder and launches it with an isolated `--user-data-dir`, a loopback-only `BCC_VERIFY_CONFIG`, and `--remote-debugging-port=<free-port>` on `127.0.0.1` so nothing ever touches `~/Library/Application Support/desktop` or `desktop-dev`.
- Desktop PINs are always enabled (`246813` by default, or unset with `--setup-pin-in-ui` so the first-run PIN setup UI is driven directly). On a `--setup-pin-in-ui` run, `seed` refuses until the PIN is set in the app; set `246813` there, then run `seed`. It also makes the fake mempool the only price source, which launch can't do before a PIN exists. With `--fresh --setup-pin-in-ui` the run stays fresh: `seed` refuses even after the PIN is set, so the price settings stay as the app left them and the doctor's `prices` check fails.
- Release checks are disabled by default; pass `--release-tag <tag>` (for example `v99.0.0_0`) to serve that tag from the local fake `/latest.json` endpoint.
- `--electron` does not combine with `--desktop` or `--pin`.

For a repeatable end-to-end gate (for example on Electron bumps or desktop PRs), run `helpers/verify smoke [--app <path>] [--tor-mode online|allow-offline] [--keep]`. It builds and launches the packaged macOS `.app` with `--setup-pin-in-ui`, drives the real Electron BrowserWindow over CDP with `playwright-core`, verifies PIN setup/lock/unlock, Home seeded balances, hide-on-close, single-instance lock, desktop Settings (Electrum profile add/test/connect/delete, Statement data source persistence, Your name, SQLite WAL via `libsql`), bundled Tor startup, statement PDF preview and real Electron download, runtime hygiene, and clean `SIGTERM` shutdown with zero survivors. Evidence is written to `verify-output/<run-id>/` (`smoke.json`, `report.md`, `trace.md`, `stored.json`, screenshots, `statement-verify-seed.pdf`, and `logs/`). `--tor-mode online` is the default; `--tor-mode allow-offline` still fails on missing/broken binaries or SOCKS bind errors and flags post-SOCKS bootstrap timeouts explicitly as `offline-unverified`.

Launching a run that is already up does nothing. Seeding a seeded run does nothing; a half-seeded run is refused: launch a new one.

PINs are off unless you launch with `--pin` (Umbrel rules) or `--electron` (desktop rules). With `--pin`, Sentinel uses Umbrel's PIN rules and launch sets the run's test PIN, `246813`. The browser starts signed out: enter that PIN to sign in. The helper commands sign in with it as their own tab, so a recipe that changes the PIN must change it back before the next helper command. Wrong PINs make every sign-in wait, the helper's included. `--pin` doesn't combine with `--desktop` (whose PIN needs the Electron shell) or `--electron` (which enables desktop PINs automatically).

For features the map marks `fault`, make a fake fail on purpose: `helpers/verify fault electrum|mempool down|slow|error`. `down` refuses connections, `slow` holds every answer for five seconds, and `error` fails every request, though Electrum still answers keepalives so Sentinel stays connected. `ok` puts the fake right. The command returns once the fakes act on it. Put every fault right before the recipe ends: the doctor fails while one is on, and so does `ports` while a fake is down.

Never verify against `pnpm dev` or `turbo`: turbo drops `DATA_DIR`, so Sentinel would open the developer's own `apps/api-sentinel/data`.

## Doctor

`helpers/verify doctor`. It is read-only, prints one PASS or FAIL per check, and exits 1 if any failed. Run it before driving, after each journey, and whenever something looks off. With `--save <attempt folder>` it also writes its output to that folder's next free `doctor-<n>.log`.

| Check                                                    | On FAIL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`                                                    | No run state, or it does not parse or names another run. Launch one; cleanup still clears the old folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sentinel process` / `electron process`, `fakes process` | The recorded PID exited or was reused. Clean up and relaunch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ports`                                                  | This run's processes do not own their ports (including CDP on `--electron`). Clean up and relaunch; never drive a port another process holds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `isolation` (`--electron` only)                          | `userDataDir` is missing or not isolated inside the scratch run folder and outside `~/Library/Application Support`. Clean up and relaunch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `build`                                                  | The code changed since launch, so the running app is not the code under test. Clean up and relaunch. Edits to this skill's own files do not count.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `health`, `web app`                                      | Sentinel is up but not serving. Read `logs/sentinel.log` or `logs/electron.log` in the run folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pin`                                                    | PIN mode doesn't match the launch flags (off for standalone, `umbrel` for `--pin`, `desktop` for `--electron`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `electrum`                                               | Sentinel is not connected to this run's fake Electrum.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `prices`                                                 | The fake mempool is not the only price source. A journey changed the price settings; launch a new run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `seed`                                                   | Not seeded, or a journey removed a seeded account or the seeded statement. Seed, or launch a new run for later journeys that need the baseline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `emulators`                                              | A recorded container isn't running on its daemon, a health or bridge check failed (process, ports, shim, control API), a Ledger fault is active, the Ledger is detached or quarantined, a continuation or APDU has waited 10 seconds, a Ledger's screen isn't idle (dismiss a Flex result screen with `emulator press --device ledger --button dismiss`), a container create was interrupted, the run's records name two daemons for one container, or `containers.json` doesn't parse. Clear faults/replug with `emulator fault --device ledger --mode ok`, finish prompts with `press`/`reject`, or restart the device on quarantine. |
| `faults`                                                 | A fault is still on. Put it right with `helpers/verify fault <target> ok`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fake coverage`                                          | A fake could not serve a request. The journey may have shown an error the real services would not; extend `tools/verify/fakes.ts` before trusting results.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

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

- One retry per recipe: a first attempt and one more, to tell a flake from a failure. `evidence begin` refuses a third recorded attempt on a run. Fix the cause and try again on a new run, which counts as a new attempt in the results.
- A pass after a failed first attempt is reported as `Verified on retry (flaky)`, with the earlier failure, until the cause is fixed. Never leave a failed attempt out of the totals.
- Abandon only an attempt that is open. Once recorded, an attempt stays.
- Keep every attempt's evidence. Save each doctor run with `helpers/verify doctor --save <attempt folder>`, which writes the next free `doctor-<n>.log`, so a recovery doctor never replaces the failed one. Put faults right before the recovery doctor, and say in the trace that you did.

## Evidence

Evidence goes in `verify-output/<run-id>/`, which git ignores.

Evidence is recorded per recipe, the recipe file name without `.md` (`statements` for `statements.md`). A journey without a recipe can't be recorded: write its recipe and its map entry first.

1. Before the first recipe: `helpers/verify evidence start`. It writes `evidence.json` with the commit, whether the code had uncommitted changes at launch, the baseline (`seeded`; `fresh` for any `--fresh` run, `--setup-pin-in-ui` included; or `unseeded` when a `--setup-pin-in-ui` run without `--fresh` starts evidence before `seed`), the URL and versions (including Electron and Chromium versions on `--electron` runs). On `--electron` runs the report adds an `App bundle:` line with the bundle's source, commit and release, and the release tag served. It refuses a run whose folder holds a smoke report (`smoke.json`): launch a new run ID for recipes.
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

## Weekly online smoke

Running the desktop smoke online in the weekly verify is planned; the weekly verify doesn't run it yet. Online mode needs bundled Tor to reach the public Tor network:

```bash
helpers/verify smoke --run weekly-electron-$(date +%Y%m%d) --tor-mode online
```

- Allow 20 minutes. A cold checkout downloads Tor and the Electron dependencies and builds the `.app` before Tor starts.
- In online mode a Tor start that doesn't reach 100% fails the run, and a failed run exits 1. Still read `smoke.json` rather than trusting the exit code: a pass has `status` `pass`, all nine steps `pass` (`launch`, then checks 1 to 8), `cleanedUp` true and no hygiene errors. (`offline-unverified` comes only from `--tor-mode allow-offline`, and it exits 0.)
- Report the commit, Electron and Chromium versions, each check's status and the evidence folder from `smoke.json` and `report.md`.
- The evidence lives in this checkout's `verify-output/`. Copy it out before deleting a temporary worktree.

## Helpers

`helpers/verify <command> [args]` runs `tools/verify/<command>.ts` with tsx from the repository root.

| Command                                                                                                                             | Does                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `launch [--run <id>] [--fresh] [--desktop \| --pin \| --electron [--app <path>] [--setup-pin-in-ui] [--release-tag <tag>]]`         | Builds the UI or macOS `.app`, starts fakes and Sentinel/Electron, waits until usable.                                                    |
| `launch [...] --emulator ledger [--ledger-model <model>] [--emulator-seed <seed>] [--auto-approve]`                                 | Also starts a Ledger and its bridge, and prints the `open:` URL that reaches it.                                                          |
| `smoke [--run <id>] [--app <path>] [--tor-mode online\|allow-offline] [--keep]`                                                     | Runs the automated macOS packaged Electron end-to-end smoke and writes evidence.                                                          |
| `seed`                                                                                                                              | Adds the baseline accounts and statement.                                                                                                 |
| `doctor [--save <attempt folder>]`                                                                                                  | The read-only checks above; `--save` also writes them to the next free `doctor-<n>.log`.                                                  |
| `query --sql "SELECT ..."`                                                                                                          | Prints rows from the run's database as JSON, read-only.                                                                                   |
| `fault <electrum or mempool> <ok, down, slow or error>`                                                                             | Makes a fake fail on purpose, or puts it right.                                                                                           |
| `evidence start`                                                                                                                    | Starts `evidence.json` and `report.md`.                                                                                                   |
| `evidence begin <recipe>`                                                                                                           | Opens a recipe's next attempt and its empty folder, on a live run.                                                                        |
| `evidence record <recipe> --status <status> [--reason <text>]`                                                                      | Closes the open attempt with its outcome and rewrites the report.                                                                         |
| `evidence abandon <recipe>`                                                                                                         | Gives up the open attempt without an outcome.                                                                                             |
| `emulator start --device ledger [--model flex\|nanosp\|nanox\|stax] [--seed primary\|secondary\|empty] [--bridge [--auto-approve]]` | Starts a Speculos Ledger for the run (default Flex, primary seed). See Emulators.                                                         |
| `emulator start --device trezor [--model safe5\|safe3\|modelt\|safe3-t2b1\|safe7\|one] [--seed primary\|secondary\|empty]`          | Starts an official Trezor 2.13.1 emulator for the run (default Safe 5, secondary seed). See Emulators.                                    |
| `emulator status [--device <device>]`                                                                                               | Shows each emulator, its state on its daemon, its screen, and (for Ledger) its bridge mode, fault, attachment, generation and quarantine. |
| `emulator press --device ledger\|trezor [--button <button>]`                                                                        | Approves the prompt on the device, or presses one control (`--button`).                                                                   |
| `emulator reject --device ledger\|trezor`                                                                                           | Rejects the prompt on the device.                                                                                                         |
| `emulator fault --device ledger --mode ok\|locked\|wrong-app\|bad-sig`                                                              | Injects a sticky Ledger bridge fault, clears it, or replugs a detached Ledger (`ok`).                                                     |
| `emulator disconnect --device ledger`                                                                                               | Simulates unplugging the Ledger (same container and drive URL; replug with `fault --mode ok`).                                            |
| `emulator screenshot --device ledger\|trezor [--recipe <id>] [--step <name>]`                                                       | Saves the device's screen as `NN-<device>-<step>.png` in the open attempt.                                                                |
| `emulator stop --device ledger\|trezor\|coldcard`                                                                                   | Stops that device's bridge and removes its containers; exits 1 and keeps any it can't.                                                    |
| `cleanup`                                                                                                                           | Stops this run's processes and containers, keeps its logs, removes its scratch folder.                                                    |

The seed data and fakes live in `tools/verify/chain.ts` and `tools/verify/fakes.ts`.

## Emulators

`emulator start --device ledger` runs Ledger's unmodified Speculos image in Docker with app-bitcoin 2.5.1, built from a pinned commit with a pinned builder image and cached in `~/.cache/bitcoin-control-center/ledger-elfs` (or under `BCC_VERIFY_CACHE_DIR`). The first start per model builds the app in about 10 seconds after the builder image is pulled; a build or cached file that doesn't match its pinned SHA-256 is refused. Seeds are the public test mnemonics in `tools/verify/emulator-seeds.ts`. One Ledger per run.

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

- `emulator fault --device ledger --mode locked|wrong-app|bad-sig` injects a sticky in-memory fault in the bridge: `locked` answers `0x5515` and `wrong-app` answers `0x6d00` without touching Speculos; `bad-sig` forwards the real signing flow and flips one bit in `s` on the terminal `9000` reply. Faults persist across reloads until `emulator fault --device ledger --mode ok` or a bridge restart (`emulator stop` + `start --bridge`). Changing to a different mode while an exchange is in flight or while detached fails with 409.
- `emulator disconnect --device ledger` detaches the device in the bridge, bumps the generation, notifies open pages over SSE, fails in-flight APDUs immediately, rejects any on-screen prompt in the background, and refuses `press`/`reject` with 409 while detached, without restarting Speculos or changing the drive URL. Replug with `emulator fault --device ledger --mode ok`.
- If a continuation is lost, an abandoned prompt leaves an unreadable/unknown screen past grace, or Speculos fails upstream, the bridge quarantines the device (refusing sessions, APDUs, button drives and `fault --mode ok` with 409). Quarantine clears only by restarting the Ledger (`emulator stop --device ledger`, then `emulator start --device ledger --bridge`, opening the new drive URL). A continuation owed for about 7 s makes the pinned Bitcoin app exit (255); status and doctor then show the container stopped (doctor still names the owed continuation), and `screenshot` and `disconnect` fail until you restart as above. Doctor fails while any fault, detach, quarantine, or stuck continuation/APDU is active.

### Trezor emulator CLI

`emulator start --device trezor [--model safe5|safe3|modelt|safe3-t2b1|safe7|one] [--seed primary|secondary|empty]` runs Trezor's official unmodified 2.13.1 Unix emulator ELF through the dynamic loader inside a locally built, content-hashed Docker runtime image (`bcc-verify-trezor-runtime:<tag>` with `trezorlib 0.20.3` from `core/v2.13.1`). `safe7` (`T3W1`) also runs the pinned Tropic01 model server (ts-tvl) beside it and pairs over THP; `one` (`T1B1`) runs the legacy 1.12.1 emulator, which has no layout tokens, so its screens are named from button requests and `screenshot` renders its 128x64 framebuffer. Default model is `safe5` (`T3T1`) and default seed is `secondary` (`all all … all`, Key 2 of the 2-of-3 multisig). Binaries are cached under `~/.cache/bitcoin-control-center/trezor-emus` (or under `BCC_VERIFY_CACHE_DIR`) and SHA-256 verified on every download, every cache hit, inside the container before `agent.py` starts the dynamic loader, and independently re-hashed by `doctor` (failing closed if no Docker daemon is recorded). At start, derived xpubs at `m/84'/0'/0'` and `m/48'/0'/0'/2'` are decoded and checked against `EMULATOR_SEEDS[seed]`. `trezor-agent.json` is tracked alongside `containers.json` and `run.json`: `emulator start` refuses while a retained or invalid credential exists, `emulator stop` and `cleanup` keep `trezor-agent.json` and container records until exact-container removal is confirmed on its recorded daemon, and `doctor` and `status` report interrupted/in-progress start reservations and stray credentials.

- `press` with no `--button` carries the on-device prompt through to completion using an explicit per-model structural layout allowlist and expected-successor state machine (never screen text), checking the allowed successor before treating idle as approval (idle counts as approval only after `yes` on a non-warning screen) and stopping fail-closed with a diagnostic screenshot on any unrecognised screen or disallowed transition (including premature idle, repeated warning menu, or non-idle after terminal confirmation). `reject` presses `no` once (and on `modelt` / Bolt confirms only the recognized two-action Quit `IconDialog` requiring `FixedHeightBar` and `Split` alongside `IconDialog` and `Button`, with no blocked components and matching button-request code) and succeeds only once the device leaves the prompt, otherwise stopping fail-closed with a diagnostic screenshot. Both enforce the 5-second prompt wait deadline across screen reads (settling through transient transition frames and mapping read timeouts to a clean fail-closed stop with diagnostic screenshot) and refuse when no prompt appears before expiry.
- `--button` sends one control: `yes`, `no`, `info`, `next`, `back`, or `middle`.
- `screenshot` captures a complete PNG (verified for signature, chunk CRCs, IHDR metadata, IDAT decompression, exact scanline length, and valid row filters) and saves `NN-trezor-<step>.png` into the open attempt (or `verify-output/<run-id>/` when none is open).
- `emulator start --device trezor --bridge [--auto-approve]` (or `launch --emulator trezor [--trezor-model safe5|safe3|modelt|safe3-t2b1|safe7|one] [--emulator-seed primary|secondary|empty] [--auto-approve]`) starts the local Trezor Suite Desktop stand-in bridge (`trezor-bridge-daemon.ts`) alongside the emulator. The bridge proxies Control Center, injects `connect-ws-shim.js` at the start of `<head>` (rewriting only `ws://127.0.0.1:21335/connect-ws` to the same-origin `/__bcc_verify/trezor/connect-ws` and blocking `window.open('about:blank')`), and speaks Trezor Connect 10 (`ping`, `popup-handshake`, `iframe-call`, `core-call-cancel`) to the emulator's `agent.py` over loopback.
- `emulator pick --device trezor --account normal|segwit|legacy [--index <n>]` or `--cancel` answers a waiting `selectAccount` call in manual mode (in `--auto-approve` mode, `selectAccount` picks `normal` account index `0` automatically and still verifies the xpub on the device screen).
- `emulator takeover --device trezor` deterministically latches an `--auto-approve` Trezor bridge into `manual` mode so subsequent prompts wait for explicit `press`/`reject` commands. `press`/`reject` with no active prompt returns promptly with `no active prompt` and preserves `auto` mode.
- **What the Suite stand-in fakes vs real Suite Desktop**: the real Trezor firmware ELF handles `getFeatures`, `getPublicKey` (with `show_display: true` on `selectAccount`), and `signMessage` (including BIP-48 `m/48'/0'/0'/2'` multisig paths). The bridge fakes only Trezor Suite Desktop's WebSocket transport and account-picker UI; it does not run the real Suite Desktop Electron app, does not open popups, and does not contact `trezor.io`. `disconnect` and `fault` for Trezor arrive in a later change.

Coldcard runner comes in a later change; until then it exits 1 saying the runner is not implemented. The packaged Electron app can't reach hardware wallet emulators yet.

## Full verification round

Run the entire release/PR verification round from one command (requires Docker running for Speculos Ledger and Trezor emulators, Google Chrome installed for Playwright web/Ledger runs, and an unlocked macOS GUI session so `desktop-shell` can verify native window hide/restore; the round holds `caffeinate` while running and refuses a full round up front with exit `2` if the macOS display is locked):

```bash
.agents/skills/verify-control-center/helpers/verify round --prefix <fresh-prefix> --out <fresh-empty-output-dir>
```

- Runs all six clean gates (`format:check`, `oxlint --deny-warnings tools/verify`, `lint`, `check`, `routes.test.tsx`, `test`), the `tools/verify` unit suite three times (normal, under 8× `yes` CPU load with zero remaining workers, normal — parsing real per-test timeouts from test source ASTs), the Trezor emulator cache/image warm-up followed by the live Docker emulator suites (`BCC_VERIFY_EMULATOR_TESTS=1`: `ledger-integration.test.ts` + `trezor-integration.test.ts`), the macOS Electron build, and every fresh isolated run (every mapped recipe from `features/map.json` plus touched Ledger journeys, manual controls, failure/cleanup paths, 3× packaged Electron smoke, and repeated desktop/release shutdown checks).
- Reuses keyed web builds (`~/.cache/bitcoin-control-center/web-builds`) and keyed Sentinel server bundles (`~/.cache/bitcoin-control-center/sentinel-builds`, or under `$BCC_VERIFY_CACHE_DIR`), keyed by commit + tree stamp and verified after build so stale or mid-edit builds are never published or reused.
- Executes web, Ledger, Trezor, and non-smoke Electron journeys concurrently across resource-capped lanes (`--web-concurrency 4`, `--ledger-concurrency 2`, `--trezor-concurrency 2`, `--electron-concurrency 2` on a 10-CPU host, with Ledger, Trezor, and packaged-sign emulator journeys sharing 3 Docker emulator slots) and the 3 packaged Electron smoke checks sequentially afterwards with an interim leftovers audit between Stage 4a and Stage 4b, each with isolated fresh run IDs, ports, data directories, Docker containers, browser contexts (with `--host-resolver-rules="MAP *.trezor.io ~NOTFOUND"` and a decoy listener on `127.0.0.1:21335` that must log zero connections), and fail-closed per-run and global cleanup audits, followed by a full-repo start/end tree-stamp check (including `.agents/` and untracked files) and fail-closed coverage parity report (`parity.md`, `results.jsonl`, `round-summary.json`, `leftovers.log`). Full rounds track `packaged-sign-<device>` (`electron` lane) coverage for every implemented emulated device: `packaged-sign-trezor` stays `PENDING` (never `PASS`, not a hard failure) until chunk 5 lands it, and `packaged-sign-ledger` stays `PENDING` until chunk 6 lands it, shown clearly in both `parity.md` and `round-summary.json`; once each chunk removes its pending mark, that row becomes a required hard-fail `electron`-lane check (missing, failing, or non-packaged execution cannot produce `summary.ok === true` / exit `0`).
- Pass `--require-no-prod-diff` to fail if tracked or untracked changes exist under `apps/`, `packages/`, `desktop/src`, `start9/`, or `umbrel/`. Pass `--compare <prev-results.jsonl>` to include a previous round's counts in `parity.md`.
- Output directory and exit codes: `--out` must be a fresh or empty directory (non-empty directories and already-used prefixes are refused with exit `2`). Exit `0` is emitted **only** for a full, complete `PASS` round (`summary.fullRound === true && summary.ok === true`). Exit `1` indicates a failed or crashed round (including a full round with missing coverage, or a partial selection whose own selected runs or audits fail — bannered `FAIL (PARTIAL SCOPE — NOT A FULL ROUND)` and never mistaken for a full round). Exit `2` indicates either a usage error (invalid flags, unknown `--only`, non-empty `--out`, locked macOS display on a full round) or a clean partial run (any selection via `--only` or `--skip-gates`, with or without `--allow-partial`), where unselected rows are reported as out of scope (not missing) and the output is explicitly bannered `PARTIAL` in `parity.md` and `round-summary.json` (never a full release sign-off).
