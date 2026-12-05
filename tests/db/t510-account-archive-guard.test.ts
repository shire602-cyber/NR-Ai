/**
 * T-510: POST /api/accounts/:id/archive refuses an account that is still in use.
 *
 * The ledger kernel rejects every later post to an archived account, so archiving the GL account
 * of an active bank account (or one with a posted balance, live sub-accounts or a vendor default)
 * would break bank import, payments and reconciliation with a generic error. The route answers
 * 409 ACCOUNT_IN_USE with the reasons in `details`; a clean unused account still archives.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function makeAccount(
  t: Tenant,
  code: string,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const r = await t.as.post(`/api/companies/${t.company.id}/accounts`, {
    code,
    nameEn: `T510 ${code}`,
    type: "expense",
    ...extra,
  });
  expect(r.status).toBeLessThan(300);
  return r.body.id as string;
}

async function isArchived(id: string): Promise<boolean> {
  const rows = await h.sql<{ is_archived: boolean }>(
    `SELECT is_archived FROM accounts WHERE id = $1`,
    [id]
  );
  return rows[0].is_archived;
}

describe("[T-510] archiving an account that is in use", () => {
  it("refuses an account that is the GL account of an active bank account", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9510");
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'T510 bank', 'FAB', 'AED', $2)`,
      [t.company.id, id]
    );
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["bank_account"]);
    expect(await isArchived(id)).toBe(false);

    // An inactive bank account no longer holds the account.
    await h.sql(`UPDATE bank_accounts SET is_active = false WHERE gl_account_id = $1`, [id]);
    expect((await t.as.post(`/api/accounts/${id}/archive`, {})).status).toBe(200);
  });

  it("refuses an account with non-archived child accounts", async () => {
    const t = await h.createTenant();
    const parent = await makeAccount(t, "9520");
    const child = await makeAccount(t, "9521", { parentId: parent });
    const r = await t.as.post(`/api/accounts/${parent}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["child_accounts"]);

    // Once the child is archived the parent can follow.
    expect((await t.as.post(`/api/accounts/${child}/archive`, {})).status).toBe(200);
    expect((await t.as.post(`/api/accounts/${parent}/archive`, {})).status).toBe(200);
  });

  it("refuses an account that is a vendor's default expense account", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9530");
    await h.sql(
      `INSERT INTO vendors (company_id, name, default_expense_account_id)
       VALUES ($1, 'T510 vendor', $2)`,
      [t.company.id, id]
    );
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["vendor_default_expense_account"]);
    expect(await isArchived(id)).toBe(false);
  });

  it("refuses a balance-sheet account with a non-zero posted balance", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9540", { type: "asset" });
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: id, debit: 100 },
        { code: "3010", credit: 100 },
      ],
    });
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["non_zero_balance"]);
    expect(r.body.details.balanceFils).toBe(10000);
    expect(await isArchived(id)).toBe(false);
  });

  it("archives balance-sheet accounts (asset and equity) whose balance nets to zero", async () => {
    const t = await h.createTenant();
    const asset = await makeAccount(t, "9541", { type: "asset" });
    const equity = await makeAccount(t, "9542", { type: "equity" });
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: asset, debit: 100 },
        { accountId: equity, credit: 100 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-03-11",
      lines: [
        { accountId: asset, credit: 100 },
        { accountId: equity, debit: 100 },
      ],
    });
    expect((await t.as.post(`/api/accounts/${asset}/archive`, {})).status).toBe(200);
    expect((await t.as.post(`/api/accounts/${equity}/archive`, {})).status).toBe(200);
  });

  it("archives an expense account that has posted activity", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9543");
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: id, debit: 100 },
        { code: "1010", credit: 100 },
      ],
    });
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(200);
    expect(await isArchived(id)).toBe(true);
  });

  it("reports every reason at once", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9544", { type: "asset" });
    await makeAccount(t, "9545", { type: "asset", parentId: id });
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'T510 bank', 'FAB', 'AED', $2)`,
      [t.company.id, id]
    );
    await h.sql(
      `INSERT INTO vendors (company_id, name, default_expense_account_id)
       VALUES ($1, 'T510 vendor', $2)`,
      [t.company.id, id]
    );
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: id, debit: 100 },
        { code: "3010", credit: 100 },
      ],
    });
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect([...r.body.details.reasons].sort()).toEqual(
      [
        "bank_account",
        "child_accounts",
        "non_zero_balance",
        "vendor_default_expense_account",
      ].sort()
    );
  });

  it("an inactive vendor's default expense account still blocks", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9546");
    await h.sql(
      `INSERT INTO vendors (company_id, name, default_expense_account_id, is_active)
       VALUES ($1, 'T510 dormant vendor', $2, false)`,
      [t.company.id, id]
    );
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.details.reasons).toEqual(["vendor_default_expense_account"]);
  });

  it("a system account still answers SYSTEM_ACCOUNT_LOCKED, not ACCOUNT_IN_USE", async () => {
    const t = await h.createTenant();
    const rows = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND is_system_account = true LIMIT 1`,
      [t.company.id]
    );
    const r = await t.as.post(`/api/accounts/${rows[0].id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("SYSTEM_ACCOUNT_LOCKED");
  });

  it("deactivating a bank-linked GL account is refused like archiving it", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9547", { type: "asset" });
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'T510 bank', 'FAB', 'AED', $2)`,
      [t.company.id, id]
    );
    const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    const rows = await h.sql<{ is_active: boolean }>(
      `SELECT is_active FROM accounts WHERE id = $1`,
      [id]
    );
    expect(rows[0].is_active).toBe(true);
    // An unused account can still be deactivated.
    const free = await makeAccount(t, "9548");
    expect((await t.as.put(`/api/accounts/${free}`, { isActive: false })).status).toBe(200);
  });

  it("archives a clean unused account with 200", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9550");
    const r = await t.as.post(`/api/accounts/${id}/archive`, { reason: "unused" });
    expect(r.status).toBe(200);
    expect(r.body.isArchived).toBe(true);
    expect(await isArchived(id)).toBe(true);
  });

  it("an equity account whose only balance is a year-end closing entry still blocks", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9570", { type: "equity" });
    const closing = await postJournalEntry(t, {
      date: "2026-03-31",
      lines: [
        { accountId: id, credit: 100 },
        { code: "1010", debit: 100 },
      ],
    });
    await h.sql(`UPDATE journal_entries SET source = 'year_end_close' WHERE id = $1`, [closing.id]);
    // The guard reads the true ledger balance over posted entries and, unlike the reports, does
    // not exclude closing entries: the closing entry moved real money into this equity account
    // (retained earnings), so archiving it would orphan that balance.
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["non_zero_balance"]);
    expect(r.body.details.balanceFils).toBe(-10000);
    expect(await isArchived(id)).toBe(false);
  });

  it("deactivating an asset account that carries a balance is refused and it stays active", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9571", { type: "asset" });
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: id, debit: 100 },
        { code: "3010", credit: 100 },
      ],
    });
    const r = await t.as.put(`/api/accounts/${id}`, { isActive: false });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["non_zero_balance"]);
    const rows = await h.sql<{ is_active: boolean }>(
      `SELECT is_active FROM accounts WHERE id = $1`,
      [id]
    );
    expect(rows[0].is_active).toBe(true);
  });

  it("answers another tenant's account id like a missing one (404)", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const id = await makeAccount(a, "9560");
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'T510 bank', 'FAB', 'AED', $2)`,
      [a.company.id, id]
    );
    const foreign = await b.as.post(`/api/accounts/${id}/archive`, {});
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).not.toBe("ACCOUNT_IN_USE");
    expect(await isArchived(id)).toBe(false);
  });
});
