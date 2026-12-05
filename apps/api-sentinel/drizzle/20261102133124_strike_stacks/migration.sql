CREATE TABLE `strike_balance_snapshots` (
	`account_id` text NOT NULL,
	`timestamp` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`balance_sats` text NOT NULL,
	`included` integer NOT NULL,
	CONSTRAINT `strike_balance_snapshots_pk` PRIMARY KEY(`account_id`, `timestamp`, `kind`, `name`),
	CONSTRAINT `fk_strike_balance_snapshots_account_id_exchange_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `exchange_accounts`(`id`) ON DELETE CASCADE,
	CONSTRAINT "strike_balance_snapshots_kind_check" CHECK("kind" IN ('main', 'stack'))
);
--> statement-breakpoint
CREATE TABLE `strike_balances` (
	`account_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`balance_sats` text NOT NULL,
	`included` integer NOT NULL,
	`is_new` integer DEFAULT false NOT NULL,
	CONSTRAINT `strike_balances_pk` PRIMARY KEY(`account_id`, `kind`, `name`),
	CONSTRAINT `fk_strike_balances_account_id_exchange_accounts_id_fk` FOREIGN KEY (`account_id`) REFERENCES `exchange_accounts`(`id`) ON DELETE CASCADE,
	CONSTRAINT "strike_balances_kind_check" CHECK("kind" IN ('main', 'stack'))
);
--> statement-breakpoint
ALTER TABLE `exchange_accounts` ADD `include_new_stacks` integer DEFAULT true NOT NULL;