# Strike new Stack, Needs Review and expired key

A user connects Strike with automatic inclusion of new Stacks turned off, sees a new Stack arrive flagged as `New Stack`, sees an unmatched Stack rename flagged as `Needs Review` and resolves it, then sees a revoked API key mark the account `Expired`, rejects a still-revoked key, and reconnects once the key works again. This recipe adds a Strike account and removes it again.

## Sub-features

Proves: `new-stack`, `needs-review`, `connect-errors`, `expired-key`, `reconnect`

## How to get to it (user POV)

- Accounts, `Add Account`, tile `Strike` (or `/accounts/verify/strike`).
- A Strike account's card on Accounts opens `/accounts/strike/<id>`, where `Choose Stacks`, `Refresh Balance` and `Reconnect Account` live.

This recipe connects from `/accounts/verify/strike` via `Add Account`, then uses the detail page and `Accounts` list to observe badges and reconnect.

## Driving it with the browser

Preconditions: the baseline. Set the run's fake Strike before starting:

```bash
helpers/verify strike set --main 0.01 --stack "House fund=0.042"
```

- **Connect with new Stacks off**: Accounts, `Add Account`, tile `Strike`. Enter `Verify Strike Review` and `verify-strike-key`, click `Continue`. Uncheck `Include new Stacks automatically` and click `Connect Account`. Click `View Strike`. Detail page shows `0.05200000 BTC` and Status `Connected`.
- **New Stack**: run `helpers/verify strike set --main 0.01 --stack "House fund=0.042" --stack "Emergency=0.005"`, then click `Refresh Balance`. Toast `Balance refreshed` appears and Amount stays `0.05200000 BTC` (`Emergency` is left out). Click `Accounts` in the navigation: card `Verify Strike Review` shows badge `New Stack` beside `Connected`. The header shows `1 Verified`, `1 Connected` and `2 Unverified`.
- **See New tag and clear badge**: open `Verify Strike Review`, click `Choose Stacks`. `Emergency` is unchecked and tagged `New`. Click `Cancel` (opening the modal marks it seen). `helpers/verify query --sql "SELECT count(*) AS new_stacks FROM strike_balances WHERE is_new = 1"` reaches 0. Click `Accounts`: once card `Verify Strike Review` shows `Connected`, `New Stack` is gone. Open `Verify Strike Review` again.
- **Needs Review**: run `helpers/verify strike set --main 0.01 --stack "Vacation=0.03" --stack "Emergency=0.005"` (`House fund` disappeared and `Vacation` appeared with a different amount), then click `Refresh Balance`. Amount drops to `0.01000000 BTC` (`Vacation` stays out). Click `Accounts`: card `Verify Strike Review` shows badge `Needs Review`.
- **Resolve Unresolved Stack**: open `Verify Strike Review`, click `Choose Stacks`. Warning `We couldn't reconcile your Stacks because some names changed in Strike. Select the Stacks you want reflected in your balance.` appears and `Vacation` is tagged `Unresolved`. Check `Vacation` (`Included` becomes `0.04000000`) and click `Save`. Amount updates to `0.04000000 BTC`.
- **Expired key**: run `helpers/verify strike revoke`, then click `Refresh Balance`. An error toast appears. The detail page shows `Strike connection expired`, Status `Expired`, and button `Reconnect Account`. Click `Accounts`. Card `Verify Strike Review` shows badge `Expired`. The header shows `1 Verified` and `2 Unverified` with no Connected count.
- **Check statement choices** by opening `Statements` and clicking `Generate Statement`. The only checkbox is `Verify Savings` and it is checked. Strike is absent. Return via `Accounts`.
- **Connect error on revoked key**: open `Verify Strike Review`, click `Reconnect Account`. Heading `Reconnect Strike Account` appears with `Account Name` prefilled (`Verify Strike Review`). Enter `still-revoked-key` in `API Key` and click `Continue`. Toast `Invalid Strike API credentials. Check your key and permissions, then try again.` appears and the form stays open.
- **Reconnect**: run `helpers/verify strike restore --key restored-strike-key` (the fake now refuses every other key, including the old `verify-strike-key`), enter `restored-strike-key` in `API Key`, and click `Continue`. The picker opens carrying over earlier choices (`Bitcoin balance` and `Vacation` checked, `Emergency` unchecked, `Included` `0.04000000`). Click `Reconnect Account`. Screen `Strike Reconnected!` appears; click `View Strike`. Status is `Connected` and Amount is `0.04000000 BTC`.
- **Refresh with the new key**: run `helpers/verify strike set --main 0.02 --stack "Vacation=0.03" --stack "Emergency=0.005"`, then click `Refresh Balance`. Toast `Balance refreshed` appears and Amount updates to `0.05000000 BTC`, so Control Center now uses the replacement key.
- **Stored proof, before removal**: `helpers/verify query --sql "SELECT a.display_name, a.balance_sats, a.credentials_connected_at IS NOT NULL AS connected, b.kind, b.name, b.included, b.is_new, b.is_unresolved FROM exchange_accounts a JOIN strike_balances b ON b.account_id = a.id ORDER BY b.kind, b.name"` into `stored.json`: `connected` is 1, `balance_sats` is `5000000`, `Bitcoin balance` and `Vacation` are included, `Emergency` is excluded, and `is_new` and `is_unresolved` are 0.
- **Check the restored connection** in `Accounts`. The header again shows `1 Verified`, `1 Connected` and `2 Unverified`. Card `Verify Strike Review` shows `Connected`.
- **Remove the account** by opening `Verify Strike Review`, clicking `Remove Account`, then `Remove` in the dialog. The URL becomes `/accounts` and the card is gone.

## Gotchas

- Always run `helpers/verify strike restore` (no `--key`) before finishing or abandoning the recipe so the fake does not stay revoked.
- Opening `Choose Stacks` immediately marks new and unresolved Stacks as seen, even if you click `Cancel`; capture the `New Stack` and `Needs Review` badges on `Accounts` before opening `Choose Stacks`.
