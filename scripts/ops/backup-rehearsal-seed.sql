-- Minimal synthetic data for .github/workflows/backup-rehearsal.yml (T-714/T-715). Run against a freshly
-- migrated THROWAWAY database only. One user, one company, two accounts and one balanced posted journal
-- entry, so the drill's row counts and balance query have something to check. No real data.
INSERT INTO users (id, email, name, password_hash)
VALUES ('00000000-0000-4000-8000-000000000001', 'rehearsal@example.invalid', 'Rehearsal User', 'not-a-real-hash');

INSERT INTO companies (id, name)
VALUES ('00000000-0000-4000-8000-0000000000c1', 'Rehearsal Co');

INSERT INTO accounts (id, company_id, code, name_en, type)
VALUES
  ('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000c1', '1010', 'Rehearsal Cash', 'asset'),
  ('00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000c1', '3010', 'Rehearsal Capital', 'equity');

INSERT INTO journal_entries (id, company_id, entry_number, date, memo, status, source, created_by)
VALUES ('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000c1', 'REH-0001',
        '2026-01-01', 'Rehearsal opening capital', 'posted', 'manual', '00000000-0000-4000-8000-000000000001');

INSERT INTO journal_lines (entry_id, account_id, debit, credit)
VALUES
  ('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000a1', 1000.00, 0),
  ('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-0000000000a2', 0, 1000.00);
