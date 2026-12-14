# Statement form with no verified wallets

A user opens the statement form on a new install, then again with only a connected Strike account. Both times the form asks them to connect a wallet. This recipe adds Strike and removes it again.

## Sub-features

Proves: `no-eligible-accounts`

## How to get to it (user POV)

- Statements, then `Generate Statement`, before and after connecting Strike through Accounts.

## Driving it with the browser

Preconditions: a fresh run with onboarding closed.

- **No accounts**: on `/statements`, click link `Generate Statement`. The URL is `/statements/create` with `First, Connect an Account.` and link `Connect Wallet` (to `/accounts/add`). There are no date fields or Generate button.
- **Before connecting Strike**, save `helpers/verify query --sql "SELECT count(*) AS accounts FROM accounts"` in `stored.json` under `initial wallets`. Expect 0.
- **Connect Strike** with the default local balance and no Stacks. Run `helpers/verify strike set --main 0.0125`. Click `Accounts`, `Add Your First Account`, then the `Strike` tile. Enter `Verify Strike` in `Account Name` and `verify-strike-key` in `API Key`. Click `Continue`. The app goes straight to `Strike Connected!`. Click `View Strike` and check the detail page shows `Connected` and `0.01250000 BTC`.
- **Open Accounts** with only Strike connected. The `Verify Strike` card shows `Connected`. The header shows `1 Connected` and no Verified count.
- **Open Statements again** and click `Generate Statement`. At `/statements/create`, check for `First, Connect an Account.` and the `Connect Wallet` link to `/accounts/add`. There are no date fields or `Generate Statement` button.
- **Save the stored proof** in `stored.json` under separate keys, in order.
  - `wallets with Strike` from `helpers/verify query --sql "SELECT count(*) AS accounts FROM accounts"` is 0.
  - `connected exchanges` from `helpers/verify query --sql "SELECT provider, display_name FROM exchange_accounts"` has one row for `strike`, `Verify Strike`.
  - `statements` from `helpers/verify query --sql "SELECT count(*) AS statements FROM statements"` is 0.
- **Return to Accounts** and open `Verify Strike`. Click `Remove Account` and confirm `Remove`. Check that `Add Your First Account` returns. Save `helpers/verify query --sql "SELECT count(*) AS exchanges FROM exchange_accounts"` under `after removal` in `stored.json`. Expect 0.

## Gotchas

- Run `helpers/verify strike restore` before finishing or abandoning the recipe.
- A screenshot can show the frame before the last action. Wait a second before capturing, and trust the page's text over the picture.
