/**
 * T-536: follow-ups to T-532's future-dated bank line guard.
 * 1. confirm-entry refuses to post a draft made on a line that is now dated in the future.
 * 2. A transfer to a counterpart account the tenant does not own is a 404 even when the line is
 *    future-dated (the target is checked before the date, like invoices and bills).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const today = () => dubaiIso(new Date());
const yearAhead = () => `${Number(today().slice(0, 4)) + 1}${today().slice(4)}`;

async function bankAccount(t: Tenant, name: string) {
  const bank = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: name,
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(bank.status, bank.text).toBe(201);
  return bank.body.id as string;
}

async function importLine(t: Tenant, bankId: string, date: string, description: string) {
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: `Date,Description,Debit,Credit\n${date},${description},105.00,`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(`${base(t)}/bank-statements/transactions?bankAccountId=${bankId}`);
  return list.body.find((l: { description: string }) => l.description === description).id as string;
}

describe("T-536 bank line future-date follow-ups", () => {
  it("confirm-entry on a draft whose line is now a year ahead -> 422, nothing posted", async () => {
    const t = await h.createTenant({ name: "T536a" });
    const bankId = await bankAccount(t, "Main");
    const expense = await accountByCode(t, "5000");
    const rule = await t.as.post(`${base(t)}/reconciliation-rules`, {
      name: "DEWA",
      matchType: "starts_with",
      matchValue: "dewa",
      accountId: expense.id,
      vatTreatment: "none",
      requireReview: true,
    });
    expect(rule.status, rule.text).toBe(201);
    const lineId = await importLine(t, bankId, today(), "DEWA BILL");
    const run = await t.as.post(`${base(t)}/reconciliation-rules/auto-match`, {});
    expect(run.status, run.text).toBe(200);
    expect(run.body).toMatchObject({ pendingReview: 1 });
    // Fixture: the draft pre-dates T-532, so move the line into the future directly.
    await h.sql(`UPDATE bank_transactions SET transaction_date = $2 WHERE id = $1`, [
      lineId,
      yearAhead(),
    ]);
    const posted = () =>
      h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND status = 'posted'`,
        [t.company.id]
      );
    const [before] = await posted();
    const r = await t.as.post(`${base(t)}/bank-statements/${lineId}/confirm-entry`, {});
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("BANK_LINE_DATE_IN_FUTURE");
    expect((await posted())[0].n).toBe(before.n);
    const [line] = await h.sql<{ is_reconciled: boolean }>(
      `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
      [lineId]
    );
    expect(line.is_reconciled).toBe(false);
    const drafts = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND status = 'draft'`,
      [t.company.id]
    );
    expect(drafts).toHaveLength(1);
  });

  it("transfer on a year-ahead line to another tenant's bank account -> 404", async () => {
    const a = await h.createTenant({ name: "T536b" });
    const b = await h.createSecondTenant();
    const aBank = await bankAccount(a, "A main");
    const bBank = await bankAccount(b, "B main");
    const lineId = await importLine(a, aBank, yearAhead(), "TRANSFER OUT");
    const r = await a.as.post(`${base(a)}/bank-statements/${lineId}/match`, {
      matchedType: "transfer",
      matchedId: bBank,
    });
    expect(r.status, r.text).toBe(404);
    expect(r.body.code).toBe("BANK_ACCOUNT_NOT_FOUND");
  });
});
