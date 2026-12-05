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

  it("refuses an account with a non-zero posted balance, allows one that nets to zero", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9540");
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { accountId: id, debit: 100 },
        { code: "1010", credit: 100 },
      ],
    });
    const r = await t.as.post(`/api/accounts/${id}/archive`, {});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ACCOUNT_IN_USE");
    expect(r.body.details.reasons).toEqual(["non_zero_balance"]);
    expect(r.body.details.balanceFils).toBe(10000);

    await postJournalEntry(t, {
      date: "2026-03-11",
      lines: [
        { accountId: id, credit: 100 },
        { code: "1010", debit: 100 },
      ],
    });
    expect((await t.as.post(`/api/accounts/${id}/archive`, {})).status).toBe(200);
    expect(await isArchived(id)).toBe(true);
  });

  it("archives a clean unused account with 200", async () => {
    const t = await h.createTenant();
    const id = await makeAccount(t, "9550");
    const r = await t.as.post(`/api/accounts/${id}/archive`, { reason: "unused" });
    expect(r.status).toBe(200);
    expect(r.body.isArchived).toBe(true);
    expect(await isArchived(id)).toBe(true);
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
