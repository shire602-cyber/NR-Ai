-- 0183_speed_missing_indexes S9 Idempotent (T-1049: indexes for hot lookups that scanned whole tables)
-- Index-only change: no column, constraint, unique rule or data changes, nothing dropped. Each index was
-- measured with EXPLAIN ANALYZE on a realistic row count (see the T-1049 PR). Plain CREATE INDEX (the
-- migration runner uses one transaction, so no CONCURRENTLY): it blocks writes to that table while it builds.
-- Hot-path matches for one journal entry (lockAndCheckEntryFree, assertCashSideEntry, statements).
CREATE INDEX IF NOT EXISTS "idx_bank_txn_matches_entry" ON "bank_transaction_matches" ("company_id", "journal_entry_id") WHERE "journal_entry_id" IS NOT NULL;
--> statement-breakpoint
-- Unmatch and reverse look up payments by journal entry, across all tenants.
CREATE INDEX IF NOT EXISTS "idx_invoice_payments_journal_entry" ON "invoice_payments" ("journal_entry_id") WHERE "journal_entry_id" IS NOT NULL;
--> statement-breakpoint
-- Every payroll run read, calculation, payslip and export filters items by run.
CREATE INDEX IF NOT EXISTS "idx_payroll_items_run" ON "payroll_items" ("payroll_run_id");
--> statement-breakpoint
-- Expense claim detail, submit, approve and mark-paid load the claim's items.
CREATE INDEX IF NOT EXISTS "idx_expense_claim_items_claim" ON "expense_claim_items" ("claim_id");
--> statement-breakpoint
-- documentMovements looks up the layer of each movement; inventory ageing reads only open layers of a company.
CREATE INDEX IF NOT EXISTS "idx_inventory_cost_layers_movement" ON "inventory_cost_layers" ("movement_id") WHERE "movement_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_inventory_cost_layers_open" ON "inventory_cost_layers" ("company_id") WHERE "remaining_qty" > 0;
--> statement-breakpoint
-- The once-a-minute retention delete reads only dispatched rows older than the retention window.
CREATE INDEX IF NOT EXISTS "idx_domain_event_outbox_dispatched" ON "domain_event_outbox" ("dispatched_at") WHERE "status" = 'dispatched';
--> statement-breakpoint
-- The once-a-minute seal job finds chains with unsealed rows; sealed rows leave this index.
CREATE INDEX IF NOT EXISTS "idx_audit_logs_unsealed" ON "audit_logs" ("chain_key") WHERE "seq" IS NULL AND "chain_key" IS NOT NULL;
--> statement-breakpoint
-- allocateEntryNumber runs entry_number LIKE 'JE-YYYYMMDD-%' under an advisory lock on every posting; a plain
-- btree cannot serve a prefix LIKE unless the database collation is C.
CREATE INDEX IF NOT EXISTS "idx_journal_entries_company_entry_number_pattern" ON "journal_entries" ("company_id", "entry_number" text_pattern_ops);
