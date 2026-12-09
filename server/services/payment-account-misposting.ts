/**
 * The rule for a payment posted to the wrong cash/bank account (see payment-account-repair.service
 * for the history): a header account, or the generic 1020 while the company has its own managed
 * bank account on another GL account. Shared by the repair finder and the idempotency replay check.
 */
import { sql } from "drizzle-orm";
import type { db } from "../db";

export const WRONG_ACCOUNT_SQL = (alias: string) => `
  (EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = ${alias}.id AND c.is_archived = false)
   OR (${alias}.code = '1020'
       AND NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.gl_account_id = ${alias}.id)
       AND EXISTS (SELECT 1 FROM bank_accounts b
                    WHERE b.company_id = ${alias}.company_id AND b.is_active = true
                      AND b.gl_account_id IS NOT NULL AND b.gl_account_id <> ${alias}.id)))`;

/** True when `accountId` is one a payment would be moved off by the payment-account repair. */
export async function isMispostedPaymentAccount(
  exec: typeof db,
  companyId: string,
  accountId: string
): Promise<boolean> {
  const { rows } = await exec.execute<{ ok: number }>(sql`
    SELECT 1 AS ok FROM accounts a
     WHERE a.id = ${accountId} AND a.company_id = ${companyId}
       AND ${sql.raw(WRONG_ACCOUNT_SQL("a"))}
     LIMIT 1`);
  return rows.length > 0;
}
