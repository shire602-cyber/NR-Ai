process.env.DB_POOL_MAX = "1";

/**
 * T-084: a fresh draft journal entry can be deleted from the Journal page. Retention protects the
 * books, and a draft that was never posted has no ledger effect, so it is exempt from the 5-year
 * guard. Anything ever posted, reversed or voided keeps the guard (and the reverse/void path).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
let t: Tenant;
let cash: string;
let capital: string;

async function journal(status: "draft" | "posted") {
  const r = await t.as.post(`/api/companies/${t.company.id}/journal`, {
    date: dubaiToday(),
    memo: `t084 ${status}`,
    status,
    lines: [
      { accountId: cash, debit: 100, credit: 0 },
      { accountId: capital, debit: 0, credit: 100 },
    ],
  });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body as { id: string };
}

const exists = async (id: string) =>
  (await h.sql(`SELECT id FROM journal_entries WHERE id = $1`, [id])).length;
const lineCount = async (id: string) =>
  (
    await h.sql<{ n: number }>(`SELECT COUNT(*)::int AS n FROM journal_lines WHERE entry_id = $1`, [
      id,
    ])
  )[0].n;

beforeAll(async () => {
  t = await h.createTenant({ name: "T084" });
  cash = (await accountByCode(t, "1020")).id;
  capital = (await accountByCode(t, "3010")).id;
});

describe("T-084 draft delete vs retention", () => {
  it("deletes a fresh draft (no aging), its lines, and audits it", async () => {
    const d = await journal("draft");
    expect(await lineCount(d.id)).toBe(2);
    const del = await t.as.delete(`/api/journal/${d.id}`);
    expect(del.status, del.text).toBe(200);
    expect(await exists(d.id)).toBe(0);
    expect(await lineCount(d.id)).toBe(0);
    const audit = await h.sql<{ action: string }>(
      `SELECT action FROM audit_logs WHERE resource_type = 'journal_entry' AND resource_id = $1`,
      [d.id]
    );
    expect(audit.map((a) => a.action)).toContain("journal.delete_draft");
  });

  it("still refuses a posted entry", async () => {
    const p = await journal("posted");
    const del = await t.as.delete(`/api/journal/${p.id}`);
    expect(del.status, del.text).toBe(409);
    expect(await exists(p.id)).toBe(1);
  });

  it("keeps the retention guard on a draft that carries posting history", async () => {
    const d = await journal("draft");
    await h.sql(`UPDATE journal_entries SET posted_at = now() WHERE id = $1`, [d.id]);
    const del = await t.as.delete(`/api/journal/${d.id}`);
    expect(del.status, del.text).toBe(409);
    expect(del.body.code).toBe("RETENTION_NOT_EXPIRED");
    expect(await exists(d.id)).toBe(1);
  });

  it("refuses a reversed and a voided entry", async () => {
    const r = await journal("posted");
    const rev = await t.as.post(`/api/journal/${r.id}/reverse`, { reason: "t084" });
    expect(rev.status, rev.text).toBeLessThan(300);
    const delRev = await t.as.delete(`/api/journal/${r.id}`);
    expect(delRev.status, delRev.text).toBe(409);
    expect(await exists(r.id)).toBe(1);

    const v = await journal("posted");
    const voided = await t.as.post(`/api/journal/${v.id}/void`, { reason: "t084" });
    expect(voided.status, voided.text).toBeLessThan(300);
    const delVoid = await t.as.delete(`/api/journal/${v.id}`);
    expect(delVoid.status, delVoid.text).toBe(409);
    expect(await exists(v.id)).toBe(1);
  });

  it("another tenant's draft is a 404", async () => {
    const d = await journal("draft");
    const other = await h.createTenant({ name: "T084Other" });
    const del = await other.as.delete(`/api/journal/${d.id}`);
    expect(del.status, del.text).toBe(404);
    expect(await exists(d.id)).toBe(1);
  });

  it("an AI-queue draft is deleted and its queue item is released, not left dangling", async () => {
    const d = await journal("draft");
    const [q] = await h.sql<{ id: string }>(
      `INSERT INTO ai_gl_queue (company_id, description, amount, transaction_date, suggested_account_id,
                                suggested_category, ai_confidence, ai_reason, status, journal_entry_id)
       VALUES ($1, 'ai draft', 100, $3, $2, 'expense', 0.95, 'rule', 'auto_posted', $4) RETURNING id`,
      [t.company.id, cash, dubaiToday(), d.id]
    );
    const del = await t.as.delete(`/api/journal/${d.id}`);
    expect(del.status, del.text).toBe(200);
    expect(await exists(d.id)).toBe(0);
    const [item] = await h.sql<{ status: string; journal_entry_id: string | null }>(
      `SELECT status, journal_entry_id FROM ai_gl_queue WHERE id = $1`,
      [q.id]
    );
    expect(item).toEqual({ status: "rejected", journal_entry_id: null });
  });

  it("releases only this company's auto_posted queue items and removes attachment rows", async () => {
    const d = await journal("draft");
    const other = await h.createTenant({ name: "T084Queue" });
    const queueRow = (companyId: string, status: string) =>
      h
        .sql<{ id: string }>(
          `INSERT INTO ai_gl_queue (company_id, description, amount, transaction_date, suggested_category,
                                    ai_confidence, ai_reason, status, journal_entry_id)
           VALUES ($1, 'ai draft', 100, $2, 'expense', 0.95, 'rule', $3, $4) RETURNING id`,
          [companyId, dubaiToday(), status, d.id]
        )
        .then((r) => r[0].id);
    const own = await queueRow(t.company.id, "auto_posted");
    const processing = await queueRow(t.company.id, "processing");
    const foreign = await queueRow(other.company.id, "auto_posted");
    await h.sql(
      `INSERT INTO journal_attachments (entry_id, company_id, file_name, content_type, storage_key, uploaded_by)
       VALUES ($1, $2, 'a.pdf', 'application/pdf', 'receipts/t084-missing.pdf', $3)`,
      [d.id, t.company.id, t.user.id]
    );

    const del = await t.as.delete(`/api/journal/${d.id}`);
    expect(del.status, del.text).toBe(200);
    const state = async (id: string) =>
      (
        await h.sql<{ status: string; journal_entry_id: string | null }>(
          `SELECT status, journal_entry_id FROM ai_gl_queue WHERE id = $1`,
          [id]
        )
      )[0];
    expect(await state(own)).toEqual({ status: "rejected", journal_entry_id: null });
    expect(await state(processing)).toEqual({ status: "processing", journal_entry_id: d.id });
    expect(await state(foreign)).toEqual({ status: "auto_posted", journal_entry_id: d.id });
    expect(
      await h.sql(`SELECT id FROM journal_attachments WHERE entry_id = $1`, [d.id])
    ).toHaveLength(0);
  });
});
