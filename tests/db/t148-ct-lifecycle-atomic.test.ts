/**
 * T-148: corporate-tax unfile, amend and filed transitions are atomic.
 *  1. Status change, ledger posting/reversal and audit row commit or roll back together.
 *  2. The refile idempotency key comes from journal rows read in the same transaction, so an
 *     unfile -> refile -> unfile -> refile cycle always posts a fresh, live provision.
 *  3. A stale caller gets 409 CT_RETURN_CONFLICT and nothing is posted or reversed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

// Lets one test make the (required, in-transaction) unfiled audit insert fail.
const failAudit = vi.hoisted(() => ({ action: null as string | null }));
vi.mock("../../server/services/audit.service", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../server/services/audit.service")>();
  return {
    ...orig,
    recordAudit: (...args: Parameters<typeof orig.recordAudit>) => {
      const params = args[0] as { action?: string };
      if (failAudit.action && params.action === failAudit.action) {
        return Promise.reject(new Error("injected audit failure"));
      }
      return orig.recordAudit(...args);
    },
  };
});

const h = useHarness();

afterEach(() => {
  failAudit.action = null;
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
  const id = created.body.id as string;
  const base = `/api/corporate-tax/returns/${id}`;
  expect((await t.as.post(`${base}/transition`, { to: "computed" })).status).toBe(200);
  expect((await reviewer.as.post(`${base}/transition`, { to: "reviewed" })).status).toBe(200);
  return { t, id, base };
}

async function file(t: Awaited<ReturnType<typeof setup>>["t"], base: string, ref: string) {
  const r = await t.as.post(`${base}/transition`, {
    to: "filed",
    filingReference: ref,
    postProvision: true,
  });
  expect(r.status, r.text).toBe(200);
  return r.body.provisionEntryId as string;
}

async function row(id: string) {
  const r = await h.sql<{
    status: string;
    provision_entry_id: string | null;
    filing_reference: string | null;
    tax_payable: string;
  }>(
    `SELECT status, provision_entry_id, filing_reference, tax_payable
       FROM corporate_tax_returns WHERE id = $1`,
    [id]
  );
  return r[0];
}

async function entryState(entryId: string) {
  const r = await h.sql<{ reversed_by_entry_id: string | null }>(
    `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
    [entryId]
  );
  return r[0];
}

async function journalState(companyId: string, id: string) {
  const r = await h.sql<{ n: number; reversed: number }>(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE reversed_by_entry_id IS NOT NULL)::int AS reversed
       FROM journal_entries WHERE company_id = $1 AND source = 'corporate_tax' AND source_id = $2`,
    [companyId, id]
  );
  return r[0];
}

async function auditCount(id: string, action: string) {
  const r = await h.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_logs WHERE resource_id = $1 AND action = $2`,
    [id, action]
  );
  return r[0].n;
}

/** Net credit on the CT payable account the provision used, over every posted line it has. */
async function payableBalance(companyId: string, provisionEntryId: string) {
  const r = await h.sql<{ bal: string }>(
    `SELECT COALESCE(sum(l.credit - l.debit), 0)::text AS bal
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE e.company_id = $1 AND e.status = 'posted'
        AND l.account_id = (SELECT account_id FROM journal_lines
                             WHERE entry_id = $2 AND credit > 0 LIMIT 1)`,
    [companyId, provisionEntryId]
  );
  return Number(r[0].bal);
}

describe("T-148 corporate-tax lifecycle atomicity", () => {
  it("[T-148] unfile: a failing audit insert rolls back the reversal and the status", async () => {
    const { t, id, base } = await setup("T148Audit");
    const provisionId = await file(t, base, "FTA-T148-A");
    const before = await row(id);
    const journalBefore = await journalState(t.company.id, id);
    const auditBefore = await auditCount(id, "corporate_tax_return.unfiled");

    failAudit.action = "corporate_tax_return.unfiled";
    const { unfileCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    const { storage } = await import("../../server/storage");
    const loaded = (await storage.getCorporateTaxReturn(id))!;
    await expect(unfileCtReturn(loaded, t.user.id, "oops")).rejects.toThrow(
      "injected audit failure"
    );
    failAudit.action = null;

    const after = await row(id);
    expect(after.status).toBe("filed");
    expect(after.filing_reference).toBe(before.filing_reference);
    expect(after.provision_entry_id).toBe(provisionId);
    expect((await entryState(provisionId)).reversed_by_entry_id).toBeNull();
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
    expect(await auditCount(id, "corporate_tax_return.unfiled")).toBe(auditBefore);
  });

  it("[T-148] unfile, refile, unfile, refile: every filing posts a fresh live provision", async () => {
    const { t, id, base } = await setup("T148Cycle");
    const seen: string[] = [];
    let ref = 0;
    for (let round = 0; round < 3; round++) {
      const provisionId = await file(t, base, `FTA-T148-C${++ref}`);
      expect(seen).not.toContain(provisionId);
      seen.push(provisionId);
      const filed = await row(id);
      expect(filed.provision_entry_id).toBe(provisionId);
      expect((await entryState(provisionId)).reversed_by_entry_id).toBeNull();
      const tax = Math.round(Number(filed.tax_payable) * 100) / 100;
      expect(tax).toBeGreaterThan(0);
      expect(await payableBalance(t.company.id, provisionId)).toBeCloseTo(tax, 2);
      if (round < 2) {
        const un = await t.as.post(`${base}/unfile`, { reason: `round ${round}` });
        expect(un.status, un.text).toBe(200);
        expect((await entryState(provisionId)).reversed_by_entry_id).toBeTruthy();
        expect(await payableBalance(t.company.id, provisionId)).toBeCloseTo(0, 2);
      }
    }
  });

  it("[T-148] a key held by a reversed entry is never replayed: the filing posts a live provision", async () => {
    const { t, id, base } = await setup("T148Taken");
    const first = await file(t, base, "FTA-T148-K1");
    expect((await t.as.post(`${base}/unfile`, { reason: "first" })).status).toBe(200);
    // Under the old audit-count scheme the next key could already be held by a reversed entry.
    const takenKey = `ct-return:${id}:provision:refile-1`;
    await h.sql(`UPDATE journal_entries SET idempotency_key = $2 WHERE id = $1`, [first, takenKey]);

    const second = await file(t, base, "FTA-T148-K2");
    expect(second).not.toBe(first);
    expect((await entryState(second)).reversed_by_entry_id).toBeNull();
    const filed = await row(id);
    expect(filed.provision_entry_id).toBe(second);
    const tax = Math.round(Number(filed.tax_payable) * 100) / 100;
    expect(await payableBalance(t.company.id, second)).toBeCloseTo(tax, 2);
  });

  it("[T-148] filing with a row loaded before an accrue gives 409 and posts nothing", async () => {
    const { t, id, base } = await setup("T148StaleAccrue");
    const { storage } = await import("../../server/storage");
    const loaded = (await storage.getCorporateTaxReturn(id))!;
    // accrue keeps the status (reviewed), so only the accrual columns tell the loaded row is stale.
    expect((await t.as.post(`${base}/accrue`, {})).status).toBe(200);
    const journalBefore = await journalState(t.company.id, id);

    const { transitionCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(
      transitionCtReturn(
        loaded,
        { to: "filed", filingReference: "FTA-T148-ACC", postProvision: true },
        t.user.id
      )
    ).rejects.toMatchObject({ code: "CT_RETURN_CONFLICT", statusCode: 409 });
    expect((await row(id)).status).toBe("reviewed");
    expect((await row(id)).provision_entry_id).toBeNull();
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
  });

  it("[T-148] a stale unfile gives 409 and reverses nothing", async () => {
    const { t, id, base } = await setup("T148StaleUnfile");
    const provisionId = await file(t, base, "FTA-T148-S1");
    const { storage } = await import("../../server/storage");
    const loaded = (await storage.getCorporateTaxReturn(id))!;
    await h.sql(`UPDATE corporate_tax_returns SET status = 'paid' WHERE id = $1`, [id]);
    const journalBefore = await journalState(t.company.id, id);

    const { unfileCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(unfileCtReturn(loaded, t.user.id, "stale")).rejects.toMatchObject({
      code: "CT_RETURN_CONFLICT",
      statusCode: 409,
    });
    expect((await row(id)).status).toBe("paid");
    expect((await entryState(provisionId)).reversed_by_entry_id).toBeNull();
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
  });

  it("[T-148] a stale filing gives 409 and posts nothing", async () => {
    const { t, id } = await setup("T148StaleFile");
    const { storage } = await import("../../server/storage");
    const loaded = (await storage.getCorporateTaxReturn(id))!;
    // A concurrent void lands between the load and the filing.
    await h.sql(`UPDATE corporate_tax_returns SET status = 'void' WHERE id = $1`, [id]);
    const journalBefore = await journalState(t.company.id, id);

    const { transitionCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(
      transitionCtReturn(
        loaded,
        { to: "filed", filingReference: "FTA-T148-X", postProvision: true },
        t.user.id
      )
    ).rejects.toMatchObject({ code: "CT_RETURN_CONFLICT", statusCode: 409 });
    const after = await row(id);
    expect(after.status).toBe("void");
    expect(after.provision_entry_id).toBeNull();
    expect(await journalState(t.company.id, id)).toEqual(journalBefore);
    expect(await auditCount(id, "corporate_tax_return.filed")).toBe(0);
  });

  it("[T-148] a stale amend gives 409, copies nothing and reverses nothing", async () => {
    const { t, id, base } = await setup("T148StaleAmend");
    const provisionId = await file(t, base, "FTA-T148-M1");
    const { storage } = await import("../../server/storage");
    const loaded = (await storage.getCorporateTaxReturn(id))!;
    await h.sql(`UPDATE corporate_tax_returns SET status = 'amended' WHERE id = $1`, [id]);
    const returnsBefore = await h.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM corporate_tax_returns WHERE company_id = $1`,
      [t.company.id]
    );

    const { amendCtReturn } = await import("../../server/services/corporate-tax/lifecycle");
    await expect(amendCtReturn(loaded, t.user.id, "stale")).rejects.toMatchObject({
      code: "CT_RETURN_CONFLICT",
      statusCode: 409,
    });
    const returnsAfter = await h.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM corporate_tax_returns WHERE company_id = $1`,
      [t.company.id]
    );
    expect(returnsAfter[0].n).toBe(returnsBefore[0].n);
    expect((await entryState(provisionId)).reversed_by_entry_id).toBeNull();
  });

  it("[T-148] amend reverses the provision and creates the draft in one step", async () => {
    const { t, id, base } = await setup("T148Amend");
    const provisionId = await file(t, base, "FTA-T148-M2");
    const res = await t.as.post(`${base}/amend`, { reason: "Corrected figures" });
    expect(res.status, res.text).toBe(201);
    expect((await row(id)).status).toBe("amended");
    expect((await entryState(provisionId)).reversed_by_entry_id).toBeTruthy();
    expect(await auditCount(id, "corporate_tax_return.amended")).toBe(1);
  });
});
