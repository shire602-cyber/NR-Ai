/**
 * T-1071: a bank line the user excluded (not part of the books, e.g. a duplicate) is not an
 * unreconciled line on the month-end checklist.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

describe("T-1071 month-end bank checklist and excluded lines", () => {
  it("counts only lines that still need reconciling", async () => {
    const t = await h.createTenant({ name: "T1071me" });
    const acct = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main",
      bankName: "ENBD",
      currency: "AED",
    });
    expect(acct.status, acct.text).toBe(201);
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: acct.body.id,
      csvContent: [
        "Date,Description,Debit,Credit",
        "2026-10-05,KEEP LINE,70.00,",
        "2026-10-06,DUPLICATE LINE,80.00,",
      ].join("\n"),
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const [dup] = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = 'DUPLICATE LINE'`,
      [t.company.id]
    );
    const ex = await t.as.post(`${base(t)}/bank-statements/${dup.id}/exclude`, {
      reason: "duplicate",
    });
    expect(ex.status, ex.text).toBe(200);
    const r = await t.as.get(`${base(t)}/month-end/checklist?period=2026-10`);
    expect(r.status, r.text).toBe(200);
    const item = r.body.checklist.find((c: { id: number }) => c.id === 1);
    expect(item.details).toBe("0/1 reconciled (1 remaining)");
  });
});
