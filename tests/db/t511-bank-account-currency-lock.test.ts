/**
 * T-511: a bank account's currency is locked once it has statement lines or its GL account has a
 * posted journal line. A PATCH to the same currency still succeeds; another tenant's account is a
 * plain 404.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bankAccount(t: Tenant, currency = "AED") {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency,
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string };
}

describe("[T-511] bank account currency lock", () => {
  it("allows a currency change on an untouched account", async () => {
    const t = await h.createTenant({ name: "Fresh" });
    const ba = await bankAccount(t);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(200);
    expect(r.body.currency).toBe("USD");
  });

  it("refuses a currency change once a statement line is imported", async () => {
    const t = await h.createTenant({ name: "Imported" });
    const ba = await bankAccount(t);
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: ba.id,
      csvContent: "Date,Description,Debit,Credit\n2026-03-01,Deposit,,100.00\n",
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_CURRENCY_LOCKED");
    const after = await t.as.get(`${base(t)}/bank-accounts`);
    const row = (after.body as Array<{ id: string; currency: string }>).find((a) => a.id === ba.id);
    expect(row?.currency).toBe("AED");
  });

  it("refuses a currency change when only a posted entry touches the GL account", async () => {
    const t = await h.createTenant({ name: "Posted" });
    const ba = await bankAccount(t);
    await postJournalEntry(t, {
      date: "2026-03-01",
      lines: [
        { accountId: ba.glAccountId, debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_CURRENCY_LOCKED");
  });

  it("accepts a PATCH whose currency equals the stored value, even with history", async () => {
    const t = await h.createTenant({ name: "Same" });
    const ba = await bankAccount(t);
    await postJournalEntry(t, {
      date: "2026-03-01",
      lines: [
        { accountId: ba.glAccountId, debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, {
      currency: "AED",
      nameEn: "Renamed",
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.nameEn).toBe("Renamed");
  });

  it("answers 404 for another tenant's bank account", async () => {
    const t = await h.createTenant({ name: "Owner" });
    const other = await h.createTenant({ name: "Stranger" });
    const ba = await bankAccount(t);
    const r = await other.as.patch(`${base(other)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(404);
  });
});
