-- 0177_bank_accounts_provider_key W5-B Idempotent (T-743: Stripe payout account key moves out of the user-editable account_number)
-- bank_accounts.provider_account_key holds the integration-owned key (`stripe:<integrationId>:<live|test>`),
-- unique per company + currency when set. Stripe accounts created by earlier code kept the key in
-- account_number as `stripe:<integrationId>`; those rows are moved to provider_account_key (the legacy,
-- mode-less key; the next sync rewrites it to the mode key) and account_number is cleared.
-- Dedupe: if a company has several rows with the same legacy key and currency (a user copied the number by
-- hand), only one is moved (the one named Stripe, then the oldest) so the unique index cannot fail; the others are left untouched.
-- Only the exact `stripe:<uuid>` shape is moved, so a number the user typed is never taken.
-- Re-running is a no-op: rows already moved have provider_account_key set and no longer match.
-- Row rewrite of the matching bank_accounts rows only (one per Stripe integration and currency).
SET LOCAL lock_timeout = '5s';

ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS provider_account_key text;

WITH ranked AS (
  SELECT id,
         account_number,
         row_number() OVER (
           PARTITION BY company_id, account_number, currency
           ORDER BY (bank_name = 'Stripe') DESC, created_at, id
         ) AS rn
    FROM bank_accounts
   WHERE provider_account_key IS NULL
     AND account_number ~ '^stripe:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
)
UPDATE bank_accounts ba
   SET provider_account_key = ranked.account_number,
       account_number = NULL,
       updated_at = now()
  FROM ranked
 WHERE ba.id = ranked.id
   AND ranked.rn = 1
   AND ba.provider_account_key IS NULL
   -- A re-run must not move a left-behind duplicate onto a key an earlier run already moved.
   AND NOT EXISTS (
     SELECT 1 FROM bank_accounts moved
      WHERE moved.company_id = ba.company_id
        AND moved.currency = ba.currency
        AND moved.provider_account_key = ranked.account_number
   );

CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_accounts_provider_key
  ON bank_accounts (company_id, provider_account_key, currency)
  WHERE provider_account_key IS NOT NULL;
