# Connect Strike and choose Stacks

A user connects a Strike account that has Stacks, picks which balances count toward Control Center, adjusts those choices later from the account page, refreshes the balance, sees the duplicate-account warning when trying to connect the same Strike account again, and removes the account. This recipe adds a Strike account and removes it again.

## Sub-features

Proves: `client-validation`, `connect`, `picker-on-connect`, `detail`, `choose-stacks-later`, `refresh`, `duplicate`, `remove`

## How to get to it (user POV)

- Accounts, `Add Account`, tile `Strike`.
- `/accounts/verify/strike` directly.
- A Strike account's card on Accounts opens its page, `/accounts/strike/<id>`.

This recipe drives the first entry point to connect, and the success screen's `View Strike` to open the detail page.

## Driving it with the browser

Preconditions: the baseline. Set the run's fake Strike before starting:

```bash
helpers/verify strike set --main 0.01 --stack "House fund=0.042" --stack "Kids' savings=0.0085"
```

- **Open the form**: Accounts, link `Add Account`, tile `Strike`. Heading `Connect Strike Account` shows fields `Account Name` and `API Key`, and buttons `Cancel` and `Continue`.
- **Client validation**: click `Continue` with both fields empty. Messages `Display name is required` and `API Key is required` appear and the form stays open.
- **Picker on connect**: enter `Verify Strike` in `Account Name` and `verify-strike-key` in `API Key`, then click `Continue`. Heading `Choose what counts toward your balance` appears with rows `Bitcoin balance` (`0.01000000`), `House fund` (`0.04200000`) and `Kids' savings` (`0.00850000`), `Included` `0.06050000` `of 0.06050000`, and `Include new Stacks automatically` checked. No duplicate-account warning shows on this first connection.
- **Exclude a Stack and connect**: uncheck `Kids' savings` (`Included` becomes `0.05200000` `of 0.06050000`) and uncheck `Include new Stacks automatically`. Click `Connect Account`. Screen `Strike Connected!` shows `0.05200000 BTC`.
- **Detail**: click `View Strike`. The URL becomes `/accounts/strike/<id>`, showing `Verify Strike`, Amount `0.05200000 BTC`, button `Choose Stacks` beside Amount, Status `Connected`, Account Type `Custodial`, and button `Refresh Balance`.
- **Choose Stacks later**: click `Choose Stacks`. Modal `Choose what counts toward your balance` opens with `Bitcoin balance` and `House fund` checked, `Kids' savings` unchecked, and `Include new Stacks automatically` unchecked. Check `Kids' savings` (`Included` becomes `0.06050000`) and click `Save`. The modal closes and Amount updates to `0.06050000 BTC`.
- **Refresh**: update the fake with `helpers/verify strike set --main 0.02 --stack "House fund=0.042" --stack "Kids' savings=0.0085"`, then click `Refresh Balance`. Toast `Balance refreshed` appears and Amount updates to `0.07050000 BTC`.
- **Open Accounts** in the navigation. Card `Verify Strike` shows `Connected` and `0.07050000 BTC`. The header shows `1 Verified`, `1 Connected` and `2 Unverified`. Check that `2 Verified` is absent.
- **Check statement choices** by opening `Statements` and clicking `Generate Statement`. The only checkbox is `Verify Savings` and it is checked. Strike is absent. Return via `Accounts`.
- **Duplicate warning**: click `Add Account`, tile `Strike`, enter `Second Strike` in `Account Name` and `second-key` in `API Key`, click `Continue`. The picker shows warning `This looks like a Strike account you've already connected.`. Click `Back`, then `Cancel` (returns to `/accounts/add`), then `Back to Accounts` to return to `/accounts`.
- **Stored proof, before removal**: `helpers/verify query --sql "SELECT a.display_name, a.balance_sats, b.kind, b.name, b.balance_sats AS part_sats, b.included FROM exchange_accounts a JOIN strike_balances b ON b.account_id = a.id ORDER BY b.kind, b.name"` into `stored.json`: `Verify Strike` with `balance_sats` `7050000` and all three parts included.
- **Remove**: open `Verify Strike`, click `Remove Account`. Dialog `Remove Verify Strike?` shows `Cancel` and `Remove`. Click `Remove`. The URL becomes `/accounts` and the card is gone. The header shows `1 Verified` and `2 Unverified` with no Connected count.
- **Stored proof, after removal**: `helpers/verify query --sql "SELECT (SELECT count(*) FROM exchange_accounts WHERE provider = 'strike') AS accounts, (SELECT count(*) FROM strike_balances) AS balances"` into `stored.json` under its own key: both 0.

## Gotchas

- Any non-empty API key works against the local fake unless `helpers/verify strike revoke` is active.
- Chakra hides the real checkbox input behind its label; click the visible row label or checkbox control and verify the `Included` total updates.
- Reset the fake Strike back to `--main 0.0125` (or whatever the next recipe needs) if reusing the run.
