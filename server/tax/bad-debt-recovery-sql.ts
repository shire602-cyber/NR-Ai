/**
 * The ONE SQL test for "a ledger entry (not the claim's own reversed_at) already carries this
 * bad-debt claim's VAT add-back". Shared by the VAT 201 engine (`collectBadDebtRelief`) and the
 * relief screen (`listBadDebtReliefClaimsDetailed`) so Box 1 and the screen cannot disagree.
 *
 * Expects the query to alias `bad_debt_relief_claims` as `c` and to LEFT JOIN the claim's last
 * reversal entry (`journal_entries`) as `last`. Evaluates to a boolean; `NULL` counts as false.
 */
export const BAD_DEBT_RECOVERY_IN_LEDGER_SQL = `(split_part(last.idempotency_key, ':', 3) = 'recover'
              OR (last.reversed_entry_id = c.journal_entry_id AND EXISTS (
                SELECT 1 FROM journal_lines jl WHERE jl.entry_id = last.id AND jl.system_vat
              ))
              OR (c.reversal_entry_id IS NULL AND c.reversed_at IS NOT NULL AND (
                SELECT COALESCE(SUM(ROUND((jl.credit - jl.debit) * 100)), 0)
                  FROM journal_entries je
                  JOIN journal_lines jl ON jl.entry_id = je.id AND jl.system_vat
                 WHERE je.company_id = c.company_id AND je.source = 'vat_bad_debt_relief'
                   AND je.source_id = c.id AND je.status = 'posted'
                   AND je.reversed_by_entry_id IS NULL
                   AND split_part(je.idempotency_key, ':', 3) = 'recover'
                   AND split_part(je.idempotency_key, ':', 4) <> 'legacy-undo'
              ) >= ROUND(c.vat_amount * 100)))`;
