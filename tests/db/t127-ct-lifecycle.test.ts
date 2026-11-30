/**
 * T-127: corporate-tax return lifecycle.
 *  1. a FILED return cannot go back to reviewed through /transition (only /unfile, which
 *     reverses the provision, clears the filing reference and audits a reason);
 *  2. voiding a return reverses its year-end accrual in the same transaction: a failed
 *     reversal (locked period) leaves the return and its accrual untouched.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name });
  await postJournalEntry(t, {
    date: "2025-06-15",
    description: "Services",
    lines: [
      { code: "1040", debit: 1_000_000 },
      { code: "4020", credit: 1_000_000 },
    ],
  });
  await postJournalEntry(t, {
    date: "2025-07-10",
    description: "Rent",
    lines: [
      { code: "5010", debit: 300_000 },
      { code: "1020", credit: 300_000 },
    ],
  });
  const reviewer = await h.createSecondTenant({ name: `${name}Reviewer` });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    reviewer.user.id,
    "accountant",
  ]);
  const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
    taxPeriodStart: "2025-01-01",
    taxPeriodEnd: "2025-12-31",
  });
  expect(created.status, created.text).toBe(201);
  const base = `/api/corporate-tax/returns/${created.body.id}`;
  const computed = await t.as.post(`${base}/transition`, { to: "computed" });
  expect(computed.status, computed.text).toBe(200);
  return { t, reviewer, id: created.body.id as string, base };
}

async function row(id: string) {
  const r = await h.sql<{
    status: string;
    filing_reference: string | null;
    provision_entry_id: string | null;
    accrual_entry_id: string | null;
  }>(
    `SELECT status, filing_reference, provision_entry_id, accrual_entry_id
       FROM corporate_tax_returns WHERE id = $1`,
    [id]
  );
  return r[0];
}

async function entry(id: string) {
  const r = await h.sql<{ status: string; reversed_by_entry_id: string | null }>(
    `SELECT status, reversed_by_entry_id FROM journal_entries WHERE id = $1`,
    [id]
  );
  return r[0];
}

async function accrue(t: Tenant, base: string) {
  const r = await t.as.post(`${base}/accrue`, {});
  expect(r.status, r.text).toBe(200);
}

describe("T-127 corporate-tax lifecycle", () => {
  it("[T-127] a filed return cannot be sent back to reviewed through /transition", async () => {
    const { t, reviewer, id, base } = await setup("T127File");
    expect((await reviewer.as.post(`${base}/transition`, { to: "reviewed" })).status).toBe(200);
    const filed = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T127-1",
      postProvision: true,
    });
    expect(filed.status, filed.text).toBe(200);
    const provisionId = filed.body.provisionEntryId as string;
    expect(provisionId).toBeTruthy();

    const back = await reviewer.as.post(`${base}/transition`, { to: "reviewed" });
    expect(back.status, back.text).toBe(409);
    expect(back.text).toContain("unfile");

    const after = await row(id);
    expect(after.status).toBe("filed");
    expect(after.filing_reference).toBe("FTA-T127-1");
    expect(after.provision_entry_id).toBe(provisionId);
    expect((await entry(provisionId)).reversed_by_entry_id).toBeNull();

    // The unfile flow stays the only way back: reverses the provision, clears the reference.
    const un = await t.as.post(`${base}/unfile`, { reason: "Filed by mistake" });
    expect(un.status, un.text).toBe(200);
    const unfiled = await row(id);
    expect(unfiled.status).toBe("reviewed");
    expect(unfiled.filing_reference).toBeNull();
    expect(unfiled.provision_entry_id).toBeNull();
    expect((await entry(provisionId)).reversed_by_entry_id).toBeTruthy();
  });

  it("[T-127] computed -> reviewed still works", async () => {
    const { reviewer, id, base } = await setup("T127Review");
    const r = await reviewer.as.post(`${base}/transition`, { to: "reviewed" });
    expect(r.status, r.text).toBe(200);
    expect((await row(id)).status).toBe("reviewed");
  });

  it("[T-127] void with an open period reverses the accrual and voids the return", async () => {
    const { t, id, base } = await setup("T127VoidOk");
    await accrue(t, base);
    const accrualId = (await row(id)).accrual_entry_id as string;
    expect(accrualId).toBeTruthy();
    const v = await t.as.post(`${base}/transition`, { to: "void" });
    expect(v.status, v.text).toBe(200);
    expect((await row(id)).status).toBe("void");
    expect((await entry(accrualId)).reversed_by_entry_id).toBeTruthy();
  });

  it("[T-127] void in a hard-locked period fails and leaves the return and accrual unchanged", async () => {
    const { t, id, base } = await setup("T127VoidLock");
    await accrue(t, base);
    const accrualId = (await row(id)).accrual_entry_id as string;
    const { lockPeriod } = await import("../../server/services/month-end.service");
    // An undated reversal moves to today when the accrual's period is locked, so lock through
    // the end of next year: the reversal is then refused whichever date it takes.
    const lockThrough = `${new Date().getUTCFullYear() + 1}-12-31`;
    await lockPeriod(t.company.id, lockThrough, t.user.id, { lockType: "hard" });

    const v = await t.as.post(`${base}/transition`, { to: "void" });
    expect(v.status, v.text).toBeGreaterThanOrEqual(400);

    expect((await row(id)).status).toBe("computed");
    const acc = await entry(accrualId);
    expect(acc.status).toBe("posted");
    expect(acc.reversed_by_entry_id).toBeNull();
  });
});
