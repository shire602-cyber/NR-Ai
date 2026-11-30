/**
 * T-142: accrueCtReturn is atomic.
 *  1. Reversal of the old accrual, the new posting, the accrual_entry_id update and the audit row
 *     run in one transaction. The update is conditional on status, company and the accrual id the
 *     caller loaded: a stale row answers 409 CT_RETURN_CONFLICT and changes nothing.
 *  2. A posting that fails after the old accrual was reversed rolls the reversal back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

// Lets one test make postJournal fail after the reversal succeeded. Everything else passes through.
const failPost = vi.hoisted(() => ({ on: false }));
vi.mock("../../server/ledger", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/ledger")>();
  return {
    ...orig,
    postJournal: (...args: Parameters<typeof orig.postJournal>) => {
      if (failPost.on) return Promise.reject(new Error("injected posting failure"));
      return orig.postJournal(...args);
    },
  };
});

const h = useHarness();

afterEach(() => {
  failPost.on = false;
});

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
  const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
    taxPeriodStart: "2025-01-01",
    taxPeriodEnd: "2025-12-31",
  });
  expect(created.status, created.text).toBe(201);
  const id = created.body.id as string;
  const base = `/api/corporate-tax/returns/${id}`;
  expect((await t.as.post(`${base}/transition`, { to: "computed" })).status).toBe(200);
  expect((await t.as.post(`${base}/accrue`, {})).status).toBe(200);
  return { t, id };
}

async function row(id: string) {
  const r = await h.sql<{ status: string; accrual_entry_id: string | null; accrued_tax: string }>(
    `SELECT status, accrual_entry_id, accrued_tax FROM corporate_tax_returns WHERE id = $1`,
    [id]
  );
  return r[0];
}

async function journalState(companyId: string, id: string) {
  const r = await h.sql<{ n: number; reversed: number }>(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE reversed_by_entry_id IS NOT NULL)::int AS reversed
       FROM journal_entries WHERE company_id = $1 AND source_id = $2`,
    [companyId, id]
  );
  return r[0];
}

async function auditCount(id: string) {
  const r = await h.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_logs
      WHERE resource_id = $1 AND action = 'corporate_tax_return.accrued'`,
    [id]
  );
  return r[0].n;
}

/** Simulates a recompute that raised the tax, then returns the row a request would have loaded. */
async function loadAfterRecompute(id: string) {
  await h.sql(`UPDATE corporate_tax_returns SET tax_payable = tax_payable + 100 WHERE id = $1`, [
    id,
  ]);
  const { storage } = await import("../../server/storage");
  return (await storage.getCorporateTaxReturn(id))!;
}

describe("T-142 accrueCtReturn atomicity", () => {
  it("[T-142] a stale loaded status gives 409 and changes nothing", async () => {
    const { t, id } = await setup("T142Status");
    const loaded = await loadAfterRecompute(id);
    const before = await row(id);
    const journalBefore = await journalState(t.company.id, id);
    const auditBefore = await auditCount(id);
    // A concurrent void lands between the load and the accrue.
    await h.sql(`UPDATE corporate_tax_returns SET status = 'void' WHERE id = $1`, [id]);

    const { accrueCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(accrueCtReturn(loaded, t.user.id)).rejects.toMatchObject({
      code: "CT_RETURN_CONFLICT",
      statusCode: 409,
    });

    const after = await row(id);
    expect(after.status).toBe("void");
    expect(after.accrual_entry_id).toBe(before.accrual_entry_id);
    expect(after.accrued_tax).toBe(before.accrued_tax);
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
    expect(await auditCount(id)).toBe(auditBefore);
  });

  it("[T-142] a stale loaded accrual id gives 409 and changes nothing", async () => {
    const { t, id } = await setup("T142AccrualId");
    const loaded = await loadAfterRecompute(id);
    const before = await row(id);
    const journalBefore = await journalState(t.company.id, id);
    // A concurrent accrue already replaced the accrual the caller loaded.
    await h.sql(`UPDATE corporate_tax_returns SET accrual_entry_id = NULL WHERE id = $1`, [id]);

    const { accrueCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(accrueCtReturn(loaded, t.user.id)).rejects.toMatchObject({
      code: "CT_RETURN_CONFLICT",
      statusCode: 409,
    });

    const after = await row(id);
    expect(after.status).toBe("computed");
    expect(after.accrual_entry_id).toBeNull();
    expect(after.accrued_tax).toBe(before.accrued_tax);
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
  });

  it("[T-142] a failing posting rolls back the reversal, the id update and the audit", async () => {
    const { t, id } = await setup("T142Rollback");
    const loaded = await loadAfterRecompute(id);
    const before = await row(id);
    const journalBefore = await journalState(t.company.id, id);
    const auditBefore = await auditCount(id);

    const { accrueCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    failPost.on = true;
    await expect(accrueCtReturn(loaded, t.user.id)).rejects.toThrow("injected posting failure");
    failPost.on = false;

    const after = await row(id);
    expect(after.accrual_entry_id).toBe(before.accrual_entry_id);
    expect(after.accrued_tax).toBe(before.accrued_tax);
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
    expect(await auditCount(id)).toBe(auditBefore);

    // The healthy path still replaces the accrual afterwards.
    const ok = await accrueCtReturn(loaded, t.user.id);
    expect(ok.changed).toBe(true);
    const done = await row(id);
    expect(done.accrual_entry_id).toBeTruthy();
    expect(done.accrual_entry_id).not.toBe(before.accrual_entry_id);
    expect(await auditCount(id)).toBe(auditBefore + 1);
  });
});
