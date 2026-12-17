# Bitcoin Control Center

Bitcoin Control Center is a local-first Bitcoin savings app. Our mission is to help you **understand, grow, protect, and eventually use your Bitcoin savings**.

Today, it brings together portfolio tracking and proof-of-reserves statements. It connects directly to an Electrum server, stores portfolio data in a local SQLite database, and runs without a Hoseki cloud account or hosted application backend.

The same React application and Sentinel backend can run in a browser during development, as a StartOS service, or as an Electron desktop application for macOS and Windows.

> [!IMPORTANT]
> Bitcoin Control Center is watch-only portfolio software. Keep wallet seeds and private keys out of the application, logs, screenshots, bug reports, and test fixtures.

## Features

- Track self-custody Bitcoin accounts using descriptors and extended public keys.
- Connect supported hardware wallets, including Ledger, Trezor, Coldcard, and Keystone workflows.
- Track supported exchange accounts: Coinbase, Kraken, Robinhood, and Strike.
- Add manually maintained Bitcoin and ETF holdings.
- Record local balance history for portfolio charts.
- Prove control of self-custody accounts with signed-message challenges.
- Generate downloadable portfolio and proof-of-reserves statements.
- Store account data and encrypted exchange credentials locally.
- Package the same application for StartOS, macOS, and Windows.

This repository intentionally excludes Hoseki Services, Armadillo, hosted authentication, billing, sharing, telemetry, and cloud deployment code.

## Contents

- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Configure Sentinel](#configure-sentinel)
- [Run the application](#run-the-application)
- [Local data and backups](#local-data-and-backups)
- [Development commands](#development-commands)
- [Testing and CI](#testing-and-ci)
- [Production builds](#production-builds)
- [StartOS packaging](#startos-packaging)
- [Releases](#releases)
- [Desktop packaging](#desktop-packaging)
- [Troubleshooting](#troubleshooting)
- [Security and privacy](#security-and-privacy)
- [Contributing](#contributing)
- [License](#license)

## Architecture

```mermaid
flowchart LR
  Browser["Browser / Electron / StartOS UI"] -->|tRPC and PDF downloads| Sentinel["Sentinel\nFastify + tRPC"]
  Sentinel --> SQLite["Local SQLite database"]
  Sentinel --> Electrum["User-selected Electrum server"]
  Sentinel --> External["Exchange and market-data APIs"]
  Sentinel --> Statements["Generated statements"]
```

| Path                   | Purpose                                                        |
| ---------------------- | -------------------------------------------------------------- |
| `apps/control-center/` | React 19 and Vite frontend                                     |
| `apps/api-sentinel/`   | Fastify/tRPC backend, SQLite storage, and statement generation |
| `packages/`            | Shared Bitcoin, wallet, UI, parsing, and utility code          |
| `start9/`              | StartOS SDK integration and multi-architecture package build   |
| `desktop/`             | Electron shell and bundled Tor integration                     |
| `docs/`                | Hardware-wallet signing test notes                             |
| `test/`                | Shared public test fixtures                                    |

Sentinel is the only application backend and owns the frontend API contract. Distribution-specific behavior belongs in `start9/`, `desktop/`, or `umbrel/`; the product does not use a hosted compatibility API.

## Prerequisites

Local browser development requires:

- Git
- Node.js 22.23.4+, 24.22.1+, or 26.12.1+ within those major versions; `.nvmrc` selects Node 22.23.4
- Corepack and pnpm 10.17.0
- Access to an Electrum server whose network matches `BITCOIN_NETWORK`
- A Chromium-based browser for WebHID hardware-wallet workflows

Optional packaging requirements are listed under [StartOS packaging](#startos-packaging) and [Desktop packaging](#desktop-packaging).

If you use `nvm`, install and select the repository's Node version with:

```bash
nvm install
nvm use
```

Confirm the active tools before installing dependencies:

```bash
node --version
corepack enable
pnpm --version
```

The root `package.json` pins pnpm through its `packageManager` field, so Corepack should select pnpm 10.17.0 automatically.

## Quick start

Clone the repository and enter its directory:

```bash
git clone https://github.com/hoseki-inc/bitcoin-control-center.git
cd bitcoin-control-center
```

Install the exact dependency graph from `pnpm-lock.yaml`:

```bash
nvm use
corepack enable
pnpm install --frozen-lockfile
```

Create Sentinel's local environment file:

```bash
cp apps/api-sentinel/.env.example apps/api-sentinel/.env
```

Edit `apps/api-sentinel/.env` and point it at your Electrum server. The checked-in example expects an unencrypted Electrum server on `127.0.0.1:50001`:

```dotenv
HOST=localhost
PORT=3400

ELECTRUM_HOST=127.0.0.1
ELECTRUM_PORT=50001
ELECTRUM_PROTOCOL=tcp

BITCOIN_NETWORK=mainnet
DATA_DIR=./data
LOG_LEVEL=info
```

Start the frontend and backend together:

```bash
pnpm dev
```

Open [http://localhost:4269](http://localhost:4269). Sentinel's health endpoint is available at [http://localhost:3400/health](http://localhost:3400/health).

Press `Ctrl+C` in the terminal to stop both processes.

## Configure Sentinel

Sentinel reads `apps/api-sentinel/.env` during local development. That file is ignored by Git.

| Variable                     | Required | Default                   | Description                                                                      |
| ---------------------------- | -------- | ------------------------- | -------------------------------------------------------------------------------- |
| `ELECTRUM_HOST`              | Yes      | None                      | Electrum hostname or IP address                                                  |
| `ELECTRUM_PORT`              | No       | `50001`                   | Electrum TCP or SSL port                                                         |
| `ELECTRUM_PROTOCOL`          | No       | `tcp`                     | `tcp` or `ssl`                                                                   |
| `BITCOIN_NETWORK`            | No       | `mainnet`                 | `mainnet` or `testnet`; must match the Electrum server                           |
| `HOST`                       | No       | `localhost`               | Address on which Sentinel listens                                                |
| `PORT`                       | No       | `3400`                    | Sentinel HTTP port                                                               |
| `DATA_DIR`                   | No       | `./data`                  | SQLite database and local secret-key directory                                   |
| `LOG_LEVEL`                  | No       | `info`                    | `trace`, `debug`, `info`, `warn`, `error`, or `fatal`                            |
| `MEMPOOL_API_URL`            | No       | `https://mempool.space`   | Base URL for market and transaction data; may point to a self-hosted instance    |
| `APP_DIR`                    | No       | Current working directory | Directory containing bundled `public/` and `assets/` folders                     |
| `SENTINEL_ALLOWED_HOSTS`     | No       | Loopback hosts            | Comma-separated additional hostnames accepted by the protected local API         |
| `SENTINEL_ALLOW_IP_HOSTS`    | No       | `false`                   | `true` also accepts any IP-address host; used where addresses are unknown        |
| `SENTINEL_WAIT_FOR_ELECTRUM` | No       | `true`                    | `false` serves the app while Electrum is unreachable instead of failing to start |
| `SOCKS_PROXY_HOST`           | No       | None                      | External Tor SOCKS host when running Sentinel on its own; desktop ignores it     |
| `SOCKS_PROXY_PORT`           | No       | None                      | External Tor SOCKS port when running Sentinel on its own; desktop ignores it     |

### Electrum connection guidance

- Prefer your own Electrum server for privacy and reliability.
- Plain `tcp` is appropriate for a loopback server or a network you trust. It is not encrypted.
- Remote Electrum servers commonly expose SSL on port `50002`, but confirm the server's actual configuration.
- A mainnet application must use a mainnet Electrum server; the same rule applies to testnet.
- An Electrum operator can observe the addresses or script hashes queried by the application. Treat a third-party server as a privacy tradeoff.

Example remote SSL configuration:

```dotenv
ELECTRUM_HOST=electrum.example.com
ELECTRUM_PORT=50002
ELECTRUM_PROTOCOL=ssl
BITCOIN_NETWORK=mainnet
```

### Binding beyond localhost

The packaged apps turn on a 6-digit PIN that every API route except sign-in and health requires: StartOS and Umbrel set `SENTINEL_PIN`, and the desktop app passes its own setting. A plain `pnpm dev` or standalone run has no PIN, so do not casually set `HOST=0.0.0.0` or expose port `3400` to an untrusted network. `node dist/cli.js reset-pin` clears the PIN at the next start, keeping all data.

`SENTINEL_ALLOWED_HOSTS` expands host and origin validation for a trusted reverse proxy or packaged environment. It is not authentication. StartOS supplies its own allowed local and onion hostnames during packaging.

`SENTINEL_ALLOW_IP_HOSTS=true` is for platforms such as Umbrel that do not tell the app its LAN or VPN addresses. An IP-address host cannot be used for DNS rebinding, and a browser origin that is an IP address is accepted only when it matches the requested host.

## Run the application

The recommended root command is:

```bash
pnpm dev
```

It invokes Turbo with both required workspace packages:

```bash
pnpm turbo run dev:standalone --filter=api-sentinel --filter=control-center
```

The normal development endpoints are:

| Service               | URL                            |
| --------------------- | ------------------------------ |
| Control Center        | `http://localhost:4269`        |
| Sentinel health check | `http://localhost:3400/health` |
| Sentinel tRPC API     | `http://localhost:3400/trpc`   |

Vite will stop with an error if `4269` is already occupied, and Sentinel will stop with an address-in-use error if `3400` is occupied. See [Port already in use](#port-already-in-use).

The desktop app uses its own port, so it can run alongside local development.

### Run the services separately

Use two terminals when you want to inspect logs independently.

Terminal 1 — Sentinel:

```bash
pnpm --filter api-sentinel dev
```

Terminal 2 — Control Center:

```bash
pnpm --filter control-center dev
```

### Preview desktop-only settings in a browser

```bash
pnpm dev:desktop
```

This runs Sentinel and the frontend as the desktop app does, including saved Electrum connections. Bundled Tor behavior requires the packaged Electron application. Stop `pnpm dev` first, since both use the development ports. Both also share the development database, where the active saved connection takes priority.

## Local data and backups

With the example configuration, local state is written under `apps/api-sentinel/data/`:

- `sentinel.db` contains account configuration, balances, history, settings, and statement metadata.
- `secrets/exchange-credentials.key` encrypts locally stored exchange credentials.
- SQLite may create `sentinel.db-wal` and `sentinel.db-shm` while Sentinel is running.

The entire directory is ignored by Git. Never commit it, upload it to an issue, or include it in a diagnostic archive.

Back up the complete data directory while Sentinel is stopped. The database and encryption key must be preserved together; restoring only the database can make saved exchange credentials unreadable.

To start with a fresh local profile without immediately deleting the old one, stop Sentinel and move the directory aside:

```bash
mv apps/api-sentinel/data apps/api-sentinel/data.backup
```

The next startup creates a new database and key. Restore the backup only while Sentinel is stopped.

Database migrations run automatically during startup. There is no separate local migration command.

The original 14 migrations are preserved as SQL files and linked Drizzle snapshots.
New profiles run this history from scratch. Fully upgraded internal profiles keep
their data: startup converts only the old `_migrations` journal to Drizzle's format
and does not replay those migrations. Both paths use the same journal and native
migrator afterward. Partial or unknown migration histories stop startup without
resetting the profile; keep the data directory intact and finish legacy upgrades
with the previous build first.

Profiles that already applied legacy migration `015_desktop_connection_profiles`
keep their saved connections and active selection without rebuilding the table.
Earlier 14-migration profiles get that table through the new Drizzle migration.

Historical migrations `003`, `005`, and `010` include comments documenting their
original data-loss hazards. They are not examples for future migrations.

After changing `apps/api-sentinel/src/db/schema.ts`, generate a descriptively named
Drizzle migration from the repository root:

```bash
pnpm --filter api-sentinel db:generate --name add_account_labels
```

Review the generated SQL and commit its snapshot alongside it. Table rebuilds must
copy existing rows before dropping the original table. Startup uses Drizzle's
native libSQL migrator, which disables foreign keys before its transaction to
prevent cascading deletes during those rebuilds.

## Development commands

Run these commands from the repository root unless noted otherwise.

| Command                  | Purpose                                                          |
| ------------------------ | ---------------------------------------------------------------- |
| `pnpm dev`               | Run Sentinel and Control Center in watch mode                    |
| `pnpm dev:desktop`       | Run both as the desktop app does, including saved connections    |
| `pnpm check`             | Run native TypeScript project-reference checks                   |
| `pnpm test`              | Run application, shared-library, and release-assembly tests      |
| `pnpm lint`              | Run Oxlint and ESLint with zero warnings allowed                 |
| `pnpm format:check`      | Verify Oxfmt formatting                                          |
| `pnpm format`            | Apply Oxfmt formatting                                           |
| `pnpm build`             | Build Sentinel and the production web application                |
| `pnpm build:ci`          | Build web, StartOS, and desktop application bundles              |
| `pnpm build:desktop:app` | Build Sentinel, the desktop web app, and Electron shell          |
| `pnpm security:audit`    | Audit root, desktop, and StartOS dependency graphs               |
| `pnpm run ci`            | Run formatting, lint, type checks, tests, and production bundles |
| `pnpm ladle:serve`       | Run the shared component-workbench development server            |
| `pnpm ladle:build`       | Build the component workbench                                    |

All 218 lint rules from issue [#91](https://github.com/hoseki-inc/bitcoin-control-center/issues/91) are configured in `.oxlintrc.json`. Oxlint runs with type-aware checking across maintained JavaScript and TypeScript source, including desktop, StartOS, tests, and repository scripts. Its default rule categories are disabled so only explicitly configured rules apply. Existing ESLint checks remain in place. Run `pnpm lint:oxlint` to check the adopted rules on their own.

Oxfmt handles repository formatting, import-statement ordering, and `package.json` sorting. Oxlint’s `import-members/sort` rule uses the existing ESLint sorter to alphabetize named imports, including imports after test setup. Both run through `pnpm format`, `pnpm format:check`, and the pre-commit hook; the named-import rule also runs with the full lint checks. Formatter settings and exclusions live in `.oxfmtrc.json`. The focused named-import configuration in `.oxlintrc.imports.json` is also inherited by `.oxlintrc.json`. Generated output and the pinned anti-slop plugin source are excluded. Local formatting, the pre-commit hook, CI, and StartOS release preparation use the same formatter.

Type checking uses native TypeScript 7.0.2 through the existing `tsc` commands in the workspace, desktop, and StartOS. The workspace and StartOS install it as `@typescript/native`; their `typescript` dependency aliases `@typescript/typescript6` 6.0.2 to retain the JavaScript compiler API required by ESLint and build tools. CI invokes the same checks. The pinned Ladle 5.1.1 patch removes a duplicate source file from its declarations folder so the checker uses Ladle’s existing `ui.d.ts`; runtime files and our story types remain unchanged. Reassess this patch when upgrading Ladle.

For format-on-save in VS Code or Cursor, install the [Oxc extension](https://marketplace.visualstudio.com/items?itemName=oxc.oxc-vscode) and select `oxc.oxc-vscode` as your default formatter, including any language-specific overrides. Disable the editor’s separate organize-imports action so it does not compete with Oxfmt’s import ordering.

Focused workflows:

```bash
# Sentinel tests only
pnpm --filter api-sentinel test

# Control Center tests only
pnpm --filter control-center test

# Control Center tests in watch mode
pnpm --filter control-center test:watch

# Build one application
pnpm --filter api-sentinel build
pnpm --filter control-center build
```

## Testing and CI

Before opening a pull request, run:

```bash
pnpm format:check
pnpm lint
pnpm check
pnpm test
pnpm build
```

Run the dependency audit after changing dependencies:

```bash
pnpm security:audit
```

Pull-request CI and `pnpm run ci` skip it, so newly published advisories don't
block unrelated pull requests; Dependabot and pull-request dependency review stay
enabled. **Release 3** runs it and won't create a draft release while a moderate or worse
finding remains outside the skips in `.github/scripts/security-audit.mjs`. It also fails when a
skipped advisory is no longer reported, so a skip is removed once it isn't needed.
[Issue 383](https://github.com/hoseki-inc/bitcoin-control-center/issues/383) tracks each skip,
why it's safe for now and what clears it.

As of October 30, 2026,
[`elliptic` GHSA-848j-6mx2-7j84](https://github.com/advisories/GHSA-848j-6mx2-7j84)
(low severity, still reported; pulled in by Trezor and browser crypto dependencies) has no
published patched version. A passing audit gate does not mean
these dependencies are free of known vulnerabilities.

The default `pnpm test` command requires only the root workspace dependencies.
Sentinel uses an async, local-file libSQL client. Sentinel tests and desktop runtime
checks exercise SQLite using the same native client.

GitHub Actions additionally installs and type-checks the standalone packaging
workspaces and runs the StartOS tests:

```bash
npm ci --prefix desktop --ignore-scripts
npm ci --prefix start9 --ignore-scripts
npm ci --prefix start9/runtime --ignore-scripts
npm --prefix desktop run check
npm --prefix start9 run check
npm --prefix start9 test
```

The complete `pnpm run ci` command requires those packaging dependencies to be
installed first. It includes `pnpm build:ci`, which builds Sentinel, the web app in
both Sentinel and desktop modes, the StartOS package definition, and the Electron
main and preload scripts. Normal pull-request CI and the local command use the
same build checks. Release 2 and 3 also run it.

CI calls the **Desktop build** and **StartOS build** workflows to build full
installable packages when a pull request or push to `main` changes application
code, dependencies, or the respective packaging inputs. Desktop checks build a
macOS ARM64 DMG and Windows x64 installer and exercise SQLite and PDF rendering
inside Electron. StartOS checks build a universal `.s9pk` for x86_64 and aarch64
and verify its package ID, version, architectures, and source commit. Both
workflows can also be run manually.

The required `verify` check waits for repository checks and every applicable
package build. It rejects failed, cancelled, or unexpectedly skipped builds.
Documentation-only changes can skip the package jobs while still completing
`verify`; the CI workflow itself always runs. Manual CI runs check both packages.

These package checks use no release credentials: desktop publishing and signing
identity discovery are disabled, and StartOS uses a temporary signing key.
Desktop installers are uploaded for review and deleted when the pull request
closes; StartOS packages stay on the disposable runners. Local `pnpm build:ci`
leaves its generated bundles in the normal ignored build directories and does not
create installers.

Dependabot checks for updates on Mondays at 02:00 Eastern using `America/New_York`
and follows daylight saving time. Keep dependency graph, Dependabot alerts, and
Dependabot security updates enabled in the repository settings.

Dependency review checks dependency changes in pull requests and rejects known
vulnerabilities with moderate or higher severity. Keep dependency graph enabled
and `dependency-review` required in branch protection. This feature requires
GitHub Code Security while the repository is private and is free once public.

The unused CodeQL workflow is not included. Keep automatic CodeQL scanning
disabled in the repository settings without disabling Code Security while
dependency review needs it. Removing workflow files alone does not stop license
charges. Keep the required `verify` and `dependency-review` checks, and remove the
obsolete `Analyze (javascript-typescript)` and `CodeQL` checks from branch
protection or rulesets before merging the workflow removal. Remove any other
required CodeQL language checks if configured.

Secret scanning and push protection are managed separately in the repository
settings and need no checked-in workflow. Keeping them enabled on a private
repository requires paid GitHub Secret Protection; standard secret scanning and
push protection are free once the repository is public.

Tests that open temporary localhost listeners may require normal host networking in restricted container or agent environments.

## Production builds

Build all root workspace targets with:

```bash
pnpm build
```

Or build each application explicitly:

```bash
pnpm --filter api-sentinel build
pnpm --filter control-center build
```

Build output is written to:

- `apps/api-sentinel/dist/` — bundled Node.js entry points and source maps
- `apps/control-center/dist/` — static production web application

The browser production build uses same-origin `/trpc` URLs and is intended to be served by the bundled Sentinel backend in a distribution package.

## StartOS packaging

The StartOS package uses the same Sentinel and Control Center builds. Packaging requires:

- Node.js, pnpm, and npm
- Docker 28.1 or later, with Buildx and support for multi-architecture builds
- The StartOS `start-cli` 2.3.0 (pinned in CI)
- `make`, `git`, and `jq`

Follow the StartOS SDK installation documentation for your platform and make sure `start-cli`, Docker, and Buildx work before building.

Build without changing the package version:

```bash
./start9/build.sh
```

The script builds Sentinel and the same-origin web application, compiles the StartOS SDK code, creates x86_64 and aarch64 images, and packs `start9/hoseki-sentinel.s9pk`.

The checked-in graph under `start9/startos/versions/` supplies the shared release version. Use the [release workflows](#releases) to prepare version changes.

Inspect the current version without building:

```bash
node start9/scripts/version.mjs check
node start9/scripts/version.mjs get
node start9/scripts/version.mjs tag
```

> [!WARNING]
> The internal StartOS package ID is `hoseki-sentinel`, and its persistent volume is `main`. Existing installations rely on both identifiers. Do not rename them without an explicit data-migration and upgrade-compatibility plan.

See the [StartOS package reference](start9/README.md) for service configuration.

## Releases

| Workflow                                                                                 | Result                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Release 1 - Prepare version](.github/workflows/release-1-prepare-version.yml)           | Choose a release type; pushes a version branch and links a prefilled PR with a required release-notes placeholder.                                                                             |
| [Release 2 - Build candidates](.github/workflows/release-2-build-candidates.yml)         | Builds StartOS, Mac ARM64, and Windows x64 test packages and the Umbrel sideload bundle from one commit; retains Actions artifacts for 14 days.                                                |
| [Release 3 - Create draft release](.github/workflows/release-3-create-draft-release.yml) | Verifies and builds all three platforms, then creates a draft GitHub Release with installers, build metadata, and checksums. Also publishes the app image to GHCR, which is public right away. |

Version preparation and draft creation run from the default branch. Replace the generated release notes before merging the version PR, and review the draft before publishing. Nothing publishes to a StartOS registry. Without signing credentials, StartOS packages are re-signed with a fresh temporary key suitable only for clean-install testing. PR package builds rehearse the same signing and verification action with a temporary key.

Store the permanent `STARTOS_DEV_KEY` only as a secret on the `release-signing` environment, never as a repository or organization secret. Configure that environment to allow only `main`, so code from any other branch never reaches the signing keys. Changes normally reach `main` through a reviewed pull request; authorized maintainers can bypass that review. Run Release 2 from `main` after merging the version PR to get signed candidates. The same environment holds the Mac Developer ID certificate as the secrets `CSC_LINK` (base64 `.p12`) and `CSC_KEY_PASSWORD`, the App Store Connect notary key as `APPLE_API_KEY_P8`, and the variables `APPLE_TEAM_ID`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`. Preserve the permanent developer key once installs rely on it. Only the isolated StartOS and Mac signing jobs ([startos-sign.yml](.github/workflows/startos-sign.yml) and [mac-sign.yml](.github/workflows/mac-sign.yml)) use `release-signing`; they run their pinned signing tools without build or dependency code.

Also set the environment variable `STARTOS_SIGNER_PUBKEY` to the key's 64-character hex public half. The job checks it before and after signing, and fails if it is configured but the private key is missing. Read the key with StartOS CLI 2.3.0 itself, which supports its PKCS#8 key format:

```bash
start-cli --id-key-path /absolute/path/to/key.pem pubkey | sed '/^-----/d' | base64 --decode | tail -c 32 | od -An -tx1 -v | tr -d ' \n'
```

## Desktop packaging

The Electron 44 desktop runtime requires macOS 13 (Ventura) or later. The pinned Tor bundles target Apple Silicon macOS and Windows x64; cross-built installers still require testing on their target systems.

The desktop package embeds Sentinel, the web application, and pinned Tor binaries. The complete build requires:

- Node.js, pnpm, and npm
- Network access to download the pinned Tor expert bundles on the first build
- `curl`, `tar`, and either `shasum` or `sha256sum`
- The native build and signing prerequisites required by Electron Builder for your host platform

Build for the current native platform (Apple Silicon macOS or Windows x64 with Git Bash):

```bash
./desktop/build.sh
```

Use `./desktop/build.sh --mac` or `./desktop/build.sh --win` to select a target. On macOS, `./desktop/build.sh --all` also cross-builds Windows. Intel Mac packages are not supported by the bundled ARM64 Tor distribution.

The build script:

1. Downloads pinned macOS and Windows Tor artifacts when absent.
2. Verifies downloaded archives against pinned SHA-256 hashes before extraction; existing bundles are reused on later builds.
3. Builds Sentinel and the desktop-mode frontend.
4. Installs Electron's isolated npm dependencies.
5. Installs the Windows x64 libSQL prebuild alongside macOS ARM64, validates both,
   and checks the native client and PDF renderer in Electron.
6. Packages installers and stages them with build metadata and checksums under `desktop/release/artifacts/mac/` and `desktop/release/artifacts/win/`.

Installers are named `Bitcoin-Control-Center-<release-tag>-<platform>-<arch>` and carry the shared release version and source commit in their metadata; `desktop/package.json` keeps the placeholder `0.0.0-dev`, which the build overrides without editing, so development runs and unofficial builds never look like a release. Builds from uncommitted changes are marked dirty, and CI rejects them.

The [desktop build workflow](.github/workflows/desktop-runtime.yml) builds both installers on pull requests and pushes to `main`, then smoke-tests the packaged runtime (SQLite, backend startup, frontend assets, saved connections, and the bundled Tor binary). Pull request installers are downloadable from the workflow run and are deleted when the pull request closes; builds from `main` are kept for 14 days. The workflow does not replace installing the DMG/EXE, exercising hardware wallets, or testing upgrades with real data.

Pull request, `main`, and local builds are ad-hoc signed, so macOS blocks them. Release 2 candidates from `main`, and every Release 3 draft, are re-signed with the project's Developer ID and notarized by Apple in a separate job that runs no build code ([Mac signing workflow](.github/workflows/mac-sign.yml)). Release 2 candidates from `main` and Release 3 drafts also sign and timestamp the Windows installer and its bundled executables when configured, in isolated jobs that run no build code ([Windows signing workflow](.github/workflows/win-sign.yml)); automatic updates are separate release work.

Run the isolated dependency checks in Electron's bundled Node runtime with:

```bash
npm ci --prefix desktop --ignore-scripts
npm --prefix desktop run install:electron
npm --prefix desktop run test:runtime
```

The explicit Electron download verifies the checksum supplied by the locked package. The runtime check uses a temporary SQLite database and synthetic PDF content; it does not open a wallet or use application data. CI runs it on macOS ARM64 and Windows x64. Installer launch, Tor, hardware-wallet signing, and visual PDF checks remain required before a desktop release.

## Troubleshooting

### Node or pnpm version errors

The repository requires Node.js 22.23.4+, 24.22.1+, or 26.12.1+ within those major versions, and pnpm 10.17.0.

These Node minimums and the pinned Electron 44.9.1 include the October 2026 eMudhra compromised-CA protections
([Node release](https://github.com/nodejs/node/releases/tag/v22.23.4),
[Electron fix](https://github.com/electron/electron/pull/55126)). Existing desktop, StartOS, and Umbrel installations
must be rebuilt, updated, and restarted to receive these fixes. Source users must switch to a patched Node runtime
and restart Sentinel; updating only the operating system's trust store does not patch Node's bundled trust store.
The application and its packaged runtime do not use PHP.

```bash
nvm install
nvm use
corepack enable
pnpm --version
```

If native packages were installed under a different Node version, select the correct version and reinstall dependencies with `pnpm install --frozen-lockfile`.

### Missing `.env` or `ELECTRUM_HOST`

Sentinel requires `ELECTRUM_HOST`. Recreate the local file if necessary:

```bash
cp apps/api-sentinel/.env.example apps/api-sentinel/.env
```

Then edit the connection values before restarting `pnpm dev`.

### Electrum connection refused, timeout, or TLS failure

- Confirm that the host is reachable from the machine running Sentinel.
- Confirm the port and `tcp`/`ssl` protocol with the Electrum operator.
- Confirm that `BITCOIN_NETWORK` matches the server.
- If the server is local, verify that it is listening on the configured interface.
- If DNS or TLS fails only in a sandbox, retry from a normal host terminal.

The desktop launcher includes certificate authorities already trusted by macOS or Windows alongside its bundled public authorities. For a StartOS Electrum interface using **Root CA**, download that authority from your trusted StartOS dashboard and follow [StartOS's certificate installation instructions](https://docs.start9.com/start-os/0.4.0.x/trust-ca.html), then fully quit and reopen the desktop app. Public TLS connections still require a valid certificate matching the configured IP address or hostname. This desktop trust setup does not change StartOS or other node distributions. The app does not install or automatically trust certificates received from a server.

### Port already in use

Check the default ports on macOS or Linux:

```bash
lsof -nP -iTCP:3400 -sTCP:LISTEN
lsof -nP -iTCP:4269 -sTCP:LISTEN
```

Stop the conflicting process or change `PORT` in Sentinel's `.env`. If you change Sentinel's port, update `VITE_BACKEND_API_URL` and `VITE_BACKEND_BASE_URL` in `apps/control-center/.env.sentinel` for local frontend development.

### Hardware wallet is not detected

- Use a Chromium-based browser for WebHID connections.
- Allow the device permission prompt and unlock the wallet.
- Open the required Bitcoin application on the hardware wallet.
- Close other wallet software that may already hold the USB connection.
- Use `localhost` rather than an arbitrary insecure remote origin.
- Coldcard and Keystone flows may use files or QR codes instead of a direct USB session.

### Empty or incorrect balances

- Verify that the account descriptor, extended public key, and network are correct.
- Verify that the Electrum server is fully synchronized.
- Check Sentinel logs for discovery or connection errors without sharing sensitive descriptor data publicly.
- Allow the first address discovery pass to finish; larger accounts can take longer.

### Reset local development data

Stop Sentinel first, then move `apps/api-sentinel/data/` aside as described in [Local data and backups](#local-data-and-backups). Keep the backup until the new profile is confirmed working.

## Security and privacy

Bitcoin Control Center is local-first, but it still communicates with outside services. Most are selected or configured by the user; the anonymous update check is the exception:

- The Electrum server receives blockchain queries related to tracked accounts.
- Exchange integrations send requests to the selected exchange's API.
- The current BTC/USD price comes from the source chosen in Settings: by default a self-hosted mempool at `MEMPOOL_API_URL` when one is configured, otherwise Block (`pricing.bitcoin.block.xyz`). Unless fallbacks are turned off, the other sources are tried in the order Block, mempool.space, Coinbase and CoinGecko while it is unavailable.
- Statement prices and transaction data use `MEMPOOL_API_URL`, which defaults to the public mempool.space instance. On desktop, Settings can send transaction lookups to the configured Electrum server instead. When `MEMPOOL_API_URL` points to a self-hosted instance, statement prices fall back to mempool.space unless fallbacks are turned off.
- Desktop and StartOS distributions may route supported connections through their packaged networking configuration.
- Packaged builds (macOS, Windows, StartOS, and Umbrel) perform an anonymous update check by fetching `https://www.bitcoincontrolcenter.com/latest.json` at start, every 6 hours while running, and again after a failed check (hourly while unreachable, or at growing intervals up to 6 hours while the site answers with an error). The first check each UTC day includes the installed app version and platform in the `User-Agent` header (for example, `BitcoinControlCenter/1.4.5 (mac)`); every other check sends plain `User-Agent: BitcoinControlCenter`. Nothing else is sent: no install ID, cookie, query string, wallet information, or account data. When your Electrum connection uses Tor, the check goes through Tor or is skipped until Tor is ready. The check can't be turned off. Runs from source never make it.

Additional safeguards:

- Sentinel binds to `localhost` by default.
- Protected API routes validate hosts, origins, and cross-site browser requests.
- Exchange credentials are encrypted using a key stored alongside the local database.
- Local `.env`, database, key, build, and runtime files are ignored by Git.
- The project does not include implicit hosted authentication, billing, or telemetry.

Do not log wallet descriptors, exchange credentials, encryption keys, seed phrases, or full third-party API responses containing secrets.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome. Keep changes within the product's local-first boundary:

- Put product and API behavior in `apps/api-sentinel/`.
- Put shared UI, wallet, and Bitcoin logic in `packages/` when Control Center uses it.
- Keep StartOS- and Electron-specific configuration in their distribution directories.
- Preserve local storage, auditability, and the absence of an implicit cloud dependency.
- Give exported TypeScript functions explicit return types.
- Prefer `Result` values for expected failures.
- Use `parse` or `parseUnknown` from `@hoseki/packages/result/lib/parse` instead of direct Zod `.parse()` or `.safeParse()` calls in new product code.
- Add tests for behavior changes and run the verification commands before submitting a PR.
- Include screenshots or videos for visible UI changes.
- Consider StartOS upgrade and persistent-data compatibility for schema or packaging changes.

Useful project documentation:

- [Release workflows](#releases)
- [Security policy](SECURITY.md)
- [StartOS package reference](start9/README.md)
- [Multisig device signing tests](docs/Multisig%20Keystore%20Device%20Signing%20Tests.md)

Dependency compatibility: React currently uses React 18 type definitions because Chakra UI 2 depends on the older global JSX model. Review that bridge when upgrading the UI system. Upgrade React Query and tRPC together when their compatibility requirements change.

## License

Bitcoin Control Center is available under the [Apache License 2.0](LICENSE).
Third-party dependencies and assets remain subject to their respective licenses.
