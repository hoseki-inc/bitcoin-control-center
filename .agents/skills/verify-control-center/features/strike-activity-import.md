# Import Strike activity CSV with Stacks

A user imports Strike CSV history onto a Strike account where a Stack is left out. Bad files, empty CSVs, and reversed monthly statements are rejected. A monthly statement with unnamed Stack transfers warns before importing and triggers the balance tie-out note. An activity export keeps the raw month net (`+₿0.06000000`) in Imported Statements while dropping the left-out Stack's side of transfers from counted portfolio history and tie-out so both match the included balance (`0.04000000` BTC). Re-importing skips duplicates, and removing a month deletes its rows. This recipe adds a Strike account and removes it again.

## Sub-features

Proves: `import`, `drop-left-out-stacks`, `monthly-statement-warning`, `tie-out-note`, `reimport`, `wrong-file`, `no-btc-rows`, `reversal`, `months`, `remove-month`

## How to get to it (user POV)

- A Strike account's card on Accounts opens `/accounts/strike/<id>`, where the `Import Strike Activity` section lives.

This recipe connects a Strike account with a left-out Stack, opens its detail page, and drives the file input under `Import Strike Activity`.

## Driving it with the browser

Preconditions: the baseline. Set the run's fake Strike before starting:

```bash
helpers/verify strike set --main 0.04 --stack "Savings=0.02"
```

- **Connect with Savings left out**: Accounts, `Add Account`, tile `Strike`. Enter `Verify Strike Import` and `verify-strike-key`, click `Continue`. Uncheck `Savings` (`Included` becomes `0.04000000`), click `Connect Account`, then `View Strike`. Heading `Import Strike Activity` and note `Using Stacks? Import the activity export from your Strike dashboard for accurate portfolio history.` appear.
- **Wrong file**: choose a `.pdf` file (`statement.pdf`) on the drop zone's file input. Toast `Please upload the CSV export, not the PDF.` appears.
- **No BTC rows**: choose a `.csv` file with only the activity export's header:

  ```csv
  Transaction ID,Time (UTC),Status,Transaction Type,Amount BTC,Description
  ```

  Toast `No Bitcoin transactions found. Upload a CSV exported from Strike.` appears.

- **Reversal**: choose a monthly-statement CSV with two rows sharing `Reference` `dup-1`:

  ```csv
  Reference,Date & Time (UTC),Transaction Type,Amount BTC,Description
  dup-1,Jan 05 2026 12:00:00,Purchase,0.01000000,
  dup-1,Jan 05 2026 12:05:00,Purchase,-0.01000000,
  ```

  Toast `This statement includes a reversed transaction. Use Activity → Generate Report in Strike and upload that CSV instead.` appears.

- **Monthly statement warning (Cancel)**: choose a monthly-statement CSV with a `Purchase` of `0.06000000` and two unnamed `Stack transfer` rows in January 2026:

  ```csv
  Reference,Date & Time (UTC),Transaction Type,Amount BTC,Description
  mon-buy-1,Jan 05 2026 12:00:00,Purchase,0.06000000,
  mon-move-out,Jan 10 2026 12:00:00,Stack transfer,-0.02000000,
  mon-move-in,Jan 10 2026 12:00:00,Stack transfer,0.02000000,
  ```

  Modal `This looks like a monthly statement` appears with `Cancel` and `Import Anyway`. Click `Cancel`: no `Imported Statements` section appears.

- **Monthly statement warning (Import Anyway) and tie-out note**: choose the same monthly-statement CSV again and click `Import Anyway`. Toast `Imported 3 transactions` appears, `Imported Statements` lists `January 2026` with `3 transactions · +₿0.06000000 net`, and the tie-out warning appears: `Your imported history is off from your balance by ₿0.02000000 because of Stack moves. Import the activity export from the Activity screen in your Strike dashboard to fix it.`
- **Remove month**: click `Remove` on `January 2026`. Toast `Removed January 2026 statement` appears, and both `Imported Statements` and the tie-out warning disappear.
- **Activity import dropping left-out Stack**: choose a Strike activity export for January 2026 with three `Completed` rows:

  ```csv
  Transaction ID,Time (UTC),Status,Transaction Type,Amount BTC,Description
  act-buy-1,2026-01-05 12:00:00,Completed,Purchase,0.06000000,
  act-move-out,2026-01-10 12:00:00,Completed,Stack transfer,-0.02000000,From bitcoin balance
  act-move-in,2026-01-10 12:00:00,Completed,Stack transfer,0.02000000,To Savings
  ```

  Toast `Imported 3 transactions` appears. Once `Importing...` clears and `Drop Strike CSV here or click to browse` returns, `Imported Statements` lists `January 2026` with `3 transactions · +₿0.06000000 net`, and no tie-out warning appears because the excluded `Savings` side (`To Savings`) is dropped from counted history and tie-out so the counted total (`0.04000000 BTC`) matches the balance. Reading `portalProve.portfolio.getData` scoped to this account for `2026-01-15` through `2026-01-20` returns `4000000` sats (`0.04000000 BTC`) for every point.

- **Reimport**: choose the exact same activity CSV again. Toast `Imported 0 transactions (3 duplicates skipped)` appears and `January 2026` still shows `3 transactions · +₿0.06000000 net`.
- **Stored proof**: `helpers/verify query --sql "SELECT external_id, type, amount_btc, description, statement_month FROM exchange_statement_txs ORDER BY external_id"` into `stored.json`: all 3 rows stored for `2026-01` (`act-buy-1`, `act-move-in`, `act-move-out`).
- **Remove month and account**: click `Remove` on `January 2026` (toast `Removed January 2026 statement`), then `Remove Account` and `Remove`. The URL becomes `/accounts` and the card is gone.

## Gotchas

- The tie-out check compares imported rows before the account's first balance snapshot with that snapshot, so use dates in the past (such as January 2026).
- The drop zone hides its `<input type="file">`; set files on that input directly when driving via Playwright.
- Activity exports identify the Stack side of a transfer via `To <Stack>` / `From <Stack>` and the main balance side via `From bitcoin balance` / `To your bitcoin balance`.
