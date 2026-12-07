-- 0174_bank_tx_processing_since W3-C Idempotent (T-628: recover bank lines stuck in 'processing')
-- bank_transactions.processing_since records when a bank match took the line (matched_type =
-- 'processing'). A crash after the claim leaves the line 'processing' for ever; the claim-time
-- recovery in bank-reconciliation.service.ts uses this column as the lease. NULL = not claimed (or
-- claimed before this column existed: treated as stale, after the posted payments are checked).
-- Additive and nullable: no rewrite.

ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS processing_since timestamp;
