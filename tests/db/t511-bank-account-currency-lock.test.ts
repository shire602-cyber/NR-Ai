/**
 * T-511: a bank account's currency is locked once it has statement lines or its GL account has a
 * posted journal line. A PATCH to the same currency still succeeds; another tenant's account is a
 * plain 404.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function currencyOf(t: Tenant, bankId: string): Promise<string | undefined> {
  const rows = await h.sql<{ currency: string }>(
    `SELECT currency FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [bankId, t.company.id]
  );
  return rows[0]?.currency;
}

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
    expect(r.body.details.reason).toBe("bank_transactions");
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
    expect(r.body.details.reason).toBe("posted_journal_lines");
  });

  it("refuses a currency change that arrives with a relink to a GL account with postings", async () => {
    const t = await h.createTenant({ name: "PatchRelink" });
    const x = await bankAccount(t);
    const busy = await bankAccount(t);
    await postJournalEntry(t, {
      date: "2026-03-01",
      lines: [
        { accountId: busy.glAccountId, debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    const r = await t.as.patch(`${base(t)}/bank-accounts/${x.id}`, {
      currency: "EUR",
      glAccountId: busy.glAccountId,
    });
    // The target GL is judged on its own: it is shared with an AED bank account.
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(r.body.details.reason).toBe("gl_account_shared");
    expect(await currencyOf(t, x.id)).toBe("AED");
  });

  it("refuses a currency change that arrives with a relink onto a different-currency GL", async () => {
    const t = await h.createTenant({ name: "PatchRelinkUsd" });
    const x = await bankAccount(t);
    const usd = await bankAccount(t, "USD");
    const r = await t.as.patch(`${base(t)}/bank-accounts/${x.id}`, {
      currency: "EUR",
      glAccountId: usd.glAccountId,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(r.body.details.reason).toBe("gl_account_shared");
    expect(await currencyOf(t, x.id)).toBe("AED");
  });

  it("keeps the currency when the relink half of a PATCH is refused with a 422", async () => {
    const t = await h.createTenant({ name: "PatchRelink422" });
    const x = await bankAccount(t);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${x.id}`, {
      currency: "EUR",
      glAccountId: (await accountByCode(t, "4020")).id,
    });
    expect(r.status, r.text).toBe(422);
    expect(await currencyOf(t, x.id)).toBe("AED");
  });

  it("lets two bank accounts share a GL only in one currency", async () => {
    const t = await h.createTenant({ name: "Shared" });
    const a = await bankAccount(t);
    const b = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Second",
      bankName: "Emirates NBD",
      currency: "AED",
      glAccountId: a.glAccountId,
    });
    expect(b.status, b.text).toBe(201);
    const other = await t.as.patch(`${base(t)}/bank-accounts/${b.body.id}`, { currency: "USD" });
    expect(other.status, other.text).toBe(409);
    expect(other.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(other.body.details.reason).toBe("gl_account_shared");
    // Changing both to one new currency, one at a time, is blocked on the first; the same
    // currency as the other account is a no-op and succeeds.
    const same = await t.as.patch(`${base(t)}/bank-accounts/${b.body.id}`, { currency: "AED" });
    expect(same.status, same.text).toBe(200);
  });

  it("allows a change to the other account's currency when the GL is shared", async () => {
    const t = await h.createTenant({ name: "SharedMatch" });
    const a = await bankAccount(t);
    const b = await bankAccount(t);
    // A legacy row left the shared GL in two currencies; moving b to a's currency is allowed.
    await h.sql(`UPDATE bank_accounts SET gl_account_id = $1, currency = 'USD' WHERE id = $2`, [
      a.glAccountId,
      b.id,
    ]);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${b.id}`, { currency: "AED" });
    expect(r.status, r.text).toBe(200);
    expect(await currencyOf(t, b.id)).toBe("AED");
  });

  it("refuses relinking or creating onto a GL used by a different-currency account", async () => {
    const t = await h.createTenant({ name: "Bypass" });
    const aed = await bankAccount(t);
    const usd = await bankAccount(t, "USD");
    const relink = await t.as.post(`${base(t)}/bank-accounts/${usd.id}/relink`, {
      glAccountId: aed.glAccountId,
    });
    expect(relink.status, relink.text).toBe(409);
    expect(relink.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(relink.body.details.reason).toBe("gl_account_shared");
    const create = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Third",
      bankName: "Emirates NBD",
      currency: "USD",
      glAccountId: aed.glAccountId,
    });
    expect(create.status, create.text).toBe(409);
    expect(create.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
  });

  it("counts legacy lines that only carry the cached GL id", async () => {
    const t = await h.createTenant({ name: "Legacy" });
    const ba = await bankAccount(t);
    await h.sql(
      `INSERT INTO bank_transactions (company_id, bank_account_id, transaction_date, description, amount)
       VALUES ($1, $2, now(), 'legacy', 10)`,
      [t.company.id, ba.glAccountId]
    );
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(409);
    expect(r.body.details.reason).toBe("bank_transactions");
  });

  it("lets an untouched account with an inactive GL change currency", async () => {
    const t = await h.createTenant({ name: "InactiveGl" });
    const ba = await bankAccount(t);
    await h.sql(`UPDATE accounts SET is_active = false WHERE id = $1`, [ba.glAccountId]);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(200);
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

  /** A posted entry written directly so the line currency tag and the entry source are exact. */
  async function insertEntry(
    t: Tenant,
    source: string,
    gl: string,
    foreignCurrency: string | null
  ): Promise<void> {
    const contra = (await accountByCode(t, "4020")).id;
    const [e] = await h.sql<{ id: string }>(
      `INSERT INTO journal_entries (company_id, entry_number, date, status, source, created_by)
       VALUES ($1, $2, now(), 'posted', $3, $4) RETURNING id`,
      [t.company.id, `T511-${source}-${Math.random().toString(36).slice(2, 8)}`, source, t.user.id]
    );
    await h.sql(
      `INSERT INTO journal_lines (entry_id, account_id, debit, credit, foreign_currency)
       VALUES ($1, $2, 100, 0, $4), ($1, $3, 0, 100, NULL)`,
      [e.id, gl, contra, foreignCurrency]
    );
  }

  it("allows relinking a USD account onto a USD GL after a revaluation", async () => {
    const t = await h.createTenant({ name: "Reval" });
    const first = await bankAccount(t, "USD");
    await insertEntry(t, "manual", first.glAccountId, "USD");
    // Revaluation posts untagged base-only lines on the foreign bank GL by design.
    await insertEntry(t, "fx_revaluation", first.glAccountId, null);
    await insertEntry(t, "fx_revaluation_reversal", first.glAccountId, null);
    // Lazy import: server modules must load after the harness has set DATABASE_URL.
    const { FX_REVALUATION_UNDO_SOURCE } = await import("../../server/services/fx/revaluation");
    await insertEntry(t, FX_REVALUATION_UNDO_SOURCE, first.glAccountId, null);
    const second = await bankAccount(t, "USD");
    const r = await t.as.post(`${base(t)}/bank-accounts/${second.id}/relink`, {
      glAccountId: first.glAccountId,
    });
    expect(r.status, r.text).toBe(200);
  });

  it("allows an AED account onto an AED GL with untagged postings (relink and create)", async () => {
    const t = await h.createTenant({ name: "AedGl" });
    const busy = await bankAccount(t);
    await postJournalEntry(t, {
      date: "2026-03-01",
      lines: [
        { accountId: busy.glAccountId, debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    const fresh = await bankAccount(t);
    const relink = await t.as.post(`${base(t)}/bank-accounts/${fresh.id}/relink`, {
      glAccountId: busy.glAccountId,
    });
    expect(relink.status, relink.text).toBe(200);
    const created = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Third",
      bankName: "Emirates NBD",
      currency: "AED",
      glAccountId: busy.glAccountId,
    });
    expect(created.status, created.text).toBe(201);
  });

  it("refuses a USD account on a GL that only has AED postings", async () => {
    const t = await h.createTenant({ name: "AedOnly" });
    const gl = await t.as.post(`${base(t)}/accounts`, {
      code: "1090",
      nameEn: "Old cash at bank",
      type: "asset",
      subType: "bank",
    });
    expect(gl.status, gl.text).toBeLessThan(300);
    await insertEntry(t, "manual", gl.body.id, null);
    const usd = await bankAccount(t, "USD");
    const r = await t.as.post(`${base(t)}/bank-accounts/${usd.id}/relink`, {
      glAccountId: gl.body.id,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(r.body.details.reason).toBe("posted_journal_lines_other_currency");
  });

  it("lets a fresh AED account move to a USD GL with USD history and become USD", async () => {
    const t = await h.createTenant({ name: "ToUsd" });
    const usd = await bankAccount(t, "USD");
    await insertEntry(t, "manual", usd.glAccountId, "USD");
    const fresh = await bankAccount(t);
    const r = await t.as.patch(`${base(t)}/bank-accounts/${fresh.id}`, {
      currency: "USD",
      glAccountId: usd.glAccountId,
    });
    expect(r.status, r.text).toBe(200);
    expect(await currencyOf(t, fresh.id)).toBe("USD");
  });

  it("answers 404 for another tenant's bank account", async () => {
    const t = await h.createTenant({ name: "Owner" });
    const other = await h.createTenant({ name: "Stranger" });
    const ba = await bankAccount(t);
    const r = await other.as.patch(`${base(other)}/bank-accounts/${ba.id}`, { currency: "USD" });
    expect(r.status, r.text).toBe(404);
  });
});
