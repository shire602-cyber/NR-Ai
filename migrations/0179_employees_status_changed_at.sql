-- 0179_employees_status_changed_at W3-D Idempotent (T-761: payroll approve guard for a deactivated employee)
-- employees.status_changed_at: when status last changed (inactive, archived, terminated, reactivated).
-- The payroll approve guard refuses a run whose item belongs to an employee who is no longer active and
-- whose status changed after the run was calculated. Existing rows stay NULL, meaning unknown: a NULL
-- never blocks approval, and only changes made after this deploy are tracked. Additive nullable column.

ALTER TABLE employees ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;
