-- 0176_payroll_settlement_reversed_at W3-D Idempotent (T-593, T-594: payroll approve staleness)
-- payroll_settlements.reversed_at: when a final settlement was reversed. The approve guard treats a
-- settlement reversed at or after a run's calculated_at as a change since calculation (the employee
-- was reactivated, so a prorated item is stale). employees.terminated_at: when a terminate-without-
-- settlement happened; the same guard uses it. Existing rows have NULL (a NULL compares as "not
-- after calculated_at", i.e. not stale; only changes made after this deploy are tracked).
-- Additive nullable columns: no rewrite.

ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS reversed_at timestamp;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS terminated_at timestamp;
