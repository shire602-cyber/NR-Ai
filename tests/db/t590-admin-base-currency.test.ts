/**
 * T-590: the admin company PATCH honours BASE_CURRENCY_LOCKED like the owner route (R14-08) and
 * writes an audit row.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

const h = useHarness();

describe("[T-590] admin PATCH /api/admin/companies/:id base currency", () => {
  it("refuses a base currency change once a journal is posted", async () => {
    const admin = await h.createTenant({ name: "T590 Admin", isAdmin: true, userType: "admin" });
    const target = await h.createTenant({ name: "T590 Posted" });
    await postJournalEntry(target, {
      date: "2026-01-15",
      lines: [
        { code: "1010", debit: 100 },
        { code: "3010", credit: 100 },
      ],
    });
    const before = await h.sql<{ base_currency: string }>(
      `SELECT base_currency FROM companies WHERE id = $1`,
      [target.company.id]
    );

    const res = await admin.as.patch(`/api/admin/companies/${target.company.id}`, {
      baseCurrency: before[0].base_currency === "USD" ? "EUR" : "USD",
    });
    expect(res.status, res.text).toBe(409);
    expect(JSON.stringify(res.body)).toContain("BASE_CURRENCY_LOCKED");

    const after = await h.sql<{ base_currency: string }>(
      `SELECT base_currency FROM companies WHERE id = $1`,
      [target.company.id]
    );
    expect(after[0].base_currency).toBe(before[0].base_currency);

    // Non-currency fields still update on the same locked company, and the edit is audited.
    const ok = await admin.as.patch(`/api/admin/companies/${target.company.id}`, {
      name: "T590 Renamed",
    });
    expect(ok.status, ok.text).toBe(200);
    const audit = await h.sql(
      `SELECT 1 FROM audit_logs WHERE company_id = $1 AND action = 'admin.company.update'`,
      [target.company.id]
    );
    expect(audit.length).toBeGreaterThan(0);
  });

  it("allows the change on a company with no posted journals", async () => {
    const admin = await h.createTenant({ name: "T590 Admin2", isAdmin: true, userType: "admin" });
    const target = await h.createTenant({ name: "T590 Empty" });
    const res = await admin.as.patch(`/api/admin/companies/${target.company.id}`, {
      baseCurrency: "USD",
    });
    expect(res.status, res.text).toBe(200);
    const rows = await h.sql<{ base_currency: string }>(
      `SELECT base_currency FROM companies WHERE id = $1`,
      [target.company.id]
    );
    expect(rows[0].base_currency).toBe("USD");
  });
});
