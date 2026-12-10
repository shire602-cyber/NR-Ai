/**
 * S8 final sweep, against the real app + Postgres:
 *   - S1 follow-up: a VAT group with a non-AED member reconciles in AED (member VAT GL converted
 *     with fx.toVatFilingCurrency, same basis as its boxes); a missing rate is 422 NO_EXCHANGE_RATE.
 *   - S5 follow-up (W5-A): deleting a report-delivery artifact row (directly or by cascade) deletes
 *     its object-storage copy through a retried queue, never blocking the delete.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const Q3 = { from: "2026-07-01", to: "2026-09-30" };

afterEach(async () => {
  const { __setObjectStoreForTests } = await import("../../server/services/fileStorage");
  __setObjectStoreForTests(null);
});

async function vatTenant(columns: Record<string, unknown> = {}) {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      ...columns,
    },
  });
}

async function issued(t: Tenant, unitPrice: number) {
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Outside Co",
    date: "2026-08-10",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Work", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
}

async function groupWithMember(memberColumns: Record<string, unknown>) {
  const rep = await vatTenant();
  const member = await vatTenant({ trn_vat_number: "100000000000011", ...memberColumns });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')`, [
    member.company.id,
    rep.user.id,
  ]);
  const g = await rep.as.put(`/api/companies/${rep.company.id}/vat/group`, {
    name: "Mixed Currency Group",
    groupTrn: "100000000000029",
    memberCompanyIds: [member.company.id],
  });
  expect(g.status, g.text).toBe(200);
  return { rep, member };
}

describe("S8 VAT group reconciliation with a non-AED member", () => {
  it("[S8-1] converts the USD member's VAT GL to AED before the group VAT-to-GL reconciliation", async () => {
    const { rep, member } = await groupWithMember({ base_currency: "USD" });
    const r = await member.as.post(`/api/companies/${member.company.id}/exchange-rates`, {
      fromCurrency: "USD",
      toCurrency: "AED",
      rate: 3.6725,
      effectiveDate: "2026-07-01",
    });
    expect(r.status, r.text).toBeLessThan(300);
    await issued(rep, 1000); // AED 50.00 VAT
    await issued(member, 1000); // USD 50.00 VAT = AED 183.63
    await issued(member, 333.33); // USD 16.67 VAT = AED 61.22

    const c = await rep.as.get(
      `/api/companies/${rep.company.id}/vat/compute?from=${Q3.from}&to=${Q3.to}`
    );
    expect(c.status, c.text).toBe(200);
    expect(c.body.issues).toEqual([]);
    expect(c.body.boxes.box1bDubaiVat).toBe(50 + 183.63 + 61.22);
    // Like with like: boxes and ledger are both AED, so nothing is unexplained.
    expect(c.body.reconciliation.hasUnexplainedDifference).toBe(false);
    const invoiceRow = c.body.reconciliation.byCategory.find(
      (row: { category: string }) => row.category === "sales"
    );
    expect(invoiceRow?.ledgerOutputFils).toBe(5000 + 18363 + 6122);

    // The return itself can be generated (the reconciliation gate passes).
    const gen = await rep.as.post(`/api/companies/${rep.company.id}/vat-returns/generate`, {
      periodStart: Q3.from,
      periodEnd: Q3.to,
    });
    expect(gen.status, gen.text).toBe(201);
    expect(gen.body.box1bDubaiVat).toBe(294.85);
  });

  it("[S8-1] a non-AED member without a rate blocks the group return with 422 NO_EXCHANGE_RATE", async () => {
    const { rep, member } = await groupWithMember({ base_currency: "EUR" });
    await issued(member, 1000);
    const gen = await rep.as.post(`/api/companies/${rep.company.id}/vat-returns/generate`, {
      periodStart: Q3.from,
      periodEnd: Q3.to,
    });
    expect(gen.status, gen.text).toBe(422);
    expect(gen.body.code).toBe("NO_EXCHANGE_RATE");

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const preview = await computeVat201({
      companyId: rep.company.id,
      from: Q3.from,
      to: Q3.to,
      allowIncomplete: true,
    });
    expect(preview.issues.map((i) => i.code)).toContain("NO_EXCHANGE_RATE");
    expect(
      preview.issues.some(
        (i) => i.documentType === "vat_group_member" && i.documentId === member.company.id
      )
    ).toBe(true);
  });
});

describe("S8 report artifacts are deleted from object storage with their rows", () => {
  async function queuedRun(bucket: Map<string, Buffer>) {
    const { __setObjectStoreForTests } = await import("../../server/services/fileStorage");
    let failDeletes = false;
    const deleted: string[] = [];
    __setObjectStoreForTests({
      put: async (key, buffer) => {
        bucket.set(key, buffer);
        return key;
      },
      get: async (key) => (bucket.has(key) ? { buffer: bucket.get(key)! } : null),
      del: async (key) => {
        if (failDeletes) throw new Error("bucket unavailable");
        bucket.delete(key);
        deleted.push(key);
      },
    });
    const t = await h.createTenant();
    const r = await t.as.post(
      `/api/companies/${t.company.id}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`,
      {}
    );
    expect(r.status, r.text).toBe(201);
    const keys = (
      await h.sql<{ storage_key: string }>(
        `SELECT storage_key FROM company_report_delivery_artifacts WHERE run_id = $1`,
        [r.body.run.id]
      )
    ).map((x) => x.storage_key);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(bucket.has(k)).toBe(true);
    return {
      t,
      runId: r.body.run.id as string,
      keys,
      deleted,
      setFail: (v: boolean) => (failDeletes = v),
    };
  }

  it("[S8-3] a run deleted by cascade queues its objects; the sweep deletes them", async () => {
    const bucket = new Map<string, Buffer>();
    const run = await queuedRun(bucket);
    // The database delete does not touch (or wait for) the object store.
    await h.sql(`DELETE FROM company_report_delivery_runs WHERE id = $1`, [run.runId]);
    for (const k of run.keys) expect(bucket.has(k)).toBe(true);
    const queued = await h.sql<{ storage_key: string; status: string }>(
      `SELECT storage_key, status FROM object_storage_deletions WHERE storage_key = ANY($1::text[])`,
      [run.keys]
    );
    expect(queued.map((q) => q.storage_key).sort()).toEqual([...run.keys].sort());

    const { processObjectDeletionQueue } =
      await import("../../server/services/object-deletion-queue");
    const res = await processObjectDeletionQueue();
    expect(res.deleted).toBeGreaterThanOrEqual(2);
    for (const k of run.keys) expect(bucket.has(k)).toBe(false);
    const left = await h.sql(
      `SELECT 1 FROM object_storage_deletions WHERE storage_key = ANY($1::text[])`,
      [run.keys]
    );
    expect(left).toHaveLength(0);
  });

  it("[S8-3] a failing bucket never blocks the delete; the failure is retried with backoff", async () => {
    const bucket = new Map<string, Buffer>();
    const run = await queuedRun(bucket);
    run.setFail(true);
    await h.sql(`DELETE FROM company_report_delivery_artifacts WHERE run_id = $1`, [run.runId]);
    const rows = await h.sql(`SELECT 1 FROM company_report_delivery_artifacts WHERE run_id = $1`, [
      run.runId,
    ]);
    expect(rows).toHaveLength(0);

    const { processObjectDeletionQueue } =
      await import("../../server/services/object-deletion-queue");
    const first = await processObjectDeletionQueue();
    expect(first.failed).toBe(2);
    const pending = await h.sql<{ attempts: number; last_error: string; status: string }>(
      `SELECT attempts, last_error, status FROM object_storage_deletions
        WHERE storage_key = ANY($1::text[])`,
      [run.keys]
    );
    expect(pending).toHaveLength(2);
    expect(pending.every((p) => p.attempts === 1 && p.status === "pending")).toBe(true);
    expect(pending[0].last_error).toContain("bucket unavailable");
    // Not due yet: a second tick inside the backoff window does nothing.
    expect((await processObjectDeletionQueue()).failed).toBe(0);

    // Once due again and the bucket recovers, the retry deletes the objects.
    run.setFail(false);
    await h.sql(
      `UPDATE object_storage_deletions SET next_attempt_at = now() - interval '1 minute'
        WHERE storage_key = ANY($1::text[])`,
      [run.keys]
    );
    const retry = await processObjectDeletionQueue();
    expect(retry.deleted).toBe(2);
    for (const k of run.keys) expect(bucket.has(k)).toBe(false);
  });

  it("[S8-3] a key still referenced by a live row (restore re-insert) is kept", async () => {
    const bucket = new Map<string, Buffer>();
    const run = await queuedRun(bucket);
    await h.sql(`INSERT INTO object_storage_deletions (storage_key, source) VALUES ($1, 'test')`, [
      run.keys[0],
    ]);
    const { processObjectDeletionQueue } =
      await import("../../server/services/object-deletion-queue");
    const res = await processObjectDeletionQueue();
    expect(res.stillReferenced).toBe(1);
    expect(bucket.has(run.keys[0])).toBe(true);
  });

  it("[S8-3] the sweep is registered as a scheduled job", async () => {
    const { registerObjectDeletionJob } =
      await import("../../server/services/object-deletion-queue");
    const { listJobs } = await import("../../server/platform/job-registry");
    registerObjectDeletionJob();
    registerObjectDeletionJob();
    expect(listJobs().filter((j) => j.name === "storage.objectDeletionSweep")).toHaveLength(1);
  });
});

describe("T-1051 object deletion queue: claim lease, no transaction across storage deletes", () => {
  const PAST = `now() - interval '1 minute'`;

  async function queue(keys: string[]) {
    const ids: string[] = [];
    for (const [i, key] of keys.entries()) {
      const rows = await h.sql<{ id: string }>(
        `INSERT INTO object_storage_deletions (storage_key, source, next_attempt_at)
         VALUES ($1, 'test', ${PAST} - ($2::int * interval '1 second')) RETURNING id`,
        [key, keys.length - i]
      );
      ids.push(rows[0].id);
    }
    return ids;
  }
  const rowOf = async (id: string) =>
    (
      await h.sql<{ attempts: number; status: string; last_error: string | null; due: boolean }>(
        `SELECT attempts, status, last_error, next_attempt_at <= now() AS due
           FROM object_storage_deletions WHERE id = $1`,
        [id]
      )
    )[0];
  const uniq = (tag: string, n = 1) =>
    Array.from({ length: n }, (_, i) => `report-artifacts/t1051-${tag}-${i}-${Date.now()}.pdf`);

  async function deps() {
    const q = await import("../../server/services/object-deletion-queue");
    const original = q.objectDeletionDeps.deleteObject;
    const originalNow = q.objectDeletionDeps.nowMs;
    return {
      q,
      restore: () => {
        q.objectDeletionDeps.deleteObject = original;
        q.objectDeletionDeps.nowMs = originalNow;
      },
    };
  }

  it("holds no row lock or open transaction while the storage delete runs", async () => {
    const [key] = uniq("nolock");
    const [id] = await queue([key]);
    const { q, restore } = await deps();
    try {
      let seen: { locked: boolean; due: boolean } | null = null;
      q.objectDeletionDeps.deleteObject = async () => {
        // Another session can update the claimed row at once (it would block on a held lock).
        const r = await h.sql<{ n: number }>(
          `UPDATE object_storage_deletions SET source = 'probe' WHERE id = $1 RETURNING 1 AS n`,
          [id]
        );
        const row = await rowOf(id);
        seen = { locked: r.length !== 1, due: row.due };
      };
      const res = await q.processObjectDeletionQueue();
      expect(res.deleted).toBe(1);
      expect(seen).toEqual({ locked: false, due: false }); // leased into the future
    } finally {
      restore();
    }
  });

  it("crash after claim: row stays leased, then is retried with attempts unchanged", async () => {
    const [key] = uniq("crash-claim");
    const [id] = await queue([key]);
    const { q, restore } = await deps();
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => void calls.push(k);
      const claimed = await q.claimDueObjectDeletions(10, q.OBJECT_DELETION_LEASE_MS);
      expect(claimed.rows.map((r) => r.id)).toContain(id);
      // The worker died here. Another sweep inside the lease must not touch the row.
      await q.processObjectDeletionQueue();
      expect(calls).not.toContain(key);
      expect((await rowOf(id)).attempts).toBe(0);
      // Lease expiry makes it due again.
      await h.sql(`UPDATE object_storage_deletions SET next_attempt_at = ${PAST} WHERE id = $1`, [
        id,
      ]);
      await q.processObjectDeletionQueue();
      expect(calls).toContain(key);
      expect(
        await h.sql(`SELECT 1 FROM object_storage_deletions WHERE id = $1`, [id])
      ).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("crash after the delete: the retry deletes again (idempotent) and clears the row", async () => {
    const [key] = uniq("crash-delete");
    const [id] = await queue([key]);
    const { q, restore } = await deps();
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => void calls.push(k);
      await q.claimDueObjectDeletions(10, q.OBJECT_DELETION_LEASE_MS);
      await q.objectDeletionDeps.deleteObject(key); // delete landed, then the worker died
      await h.sql(`UPDATE object_storage_deletions SET next_attempt_at = ${PAST} WHERE id = $1`, [
        id,
      ]);
      const res = await q.processObjectDeletionQueue();
      expect(res.deleted).toBeGreaterThanOrEqual(1);
      expect(calls.filter((c) => c === key)).toHaveLength(2);
      expect(
        await h.sql(`SELECT 1 FROM object_storage_deletions WHERE id = $1`, [id])
      ).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("two workers at once never delete the same row twice", async () => {
    const keys = uniq("two", 8);
    await queue(keys);
    const { q, restore } = await deps();
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => {
        calls.push(k);
        await new Promise((r) => setTimeout(r, 20));
      };
      await Promise.all([q.processObjectDeletionQueue(), q.processObjectDeletionQueue()]);
      for (const k of keys) expect(calls.filter((c) => c === k)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("a slow delete times out as an unknown failure: attempts +1, backoff, same error path", async () => {
    const [key] = uniq("slow");
    const [id] = await queue([key]);
    const { __setObjectStoreForTests, deleteObjectOrThrow } =
      await import("../../server/services/fileStorage");
    __setObjectStoreForTests({
      put: async (k) => k,
      get: async () => null,
      del: () => new Promise<void>(() => undefined), // never answers
    });
    const { q, restore } = await deps();
    try {
      q.objectDeletionDeps.deleteObject = (k) =>
        deleteObjectOrThrow(k, undefined, { timeoutMs: 50 });
      const res = await q.processObjectDeletionQueue();
      expect(res.failed).toBe(1);
      const row = await rowOf(id);
      expect(row.attempts).toBe(1);
      expect(row.status).toBe("pending");
      expect(row.last_error).toContain("timed out");
      expect(row.due).toBe(false);
    } finally {
      restore();
    }
  });

  it("never starts a delete without enough lease for its timeout; hands the rows back", async () => {
    const keys = uniq("nolease", 3);
    const ids = await queue(keys);
    const { q, restore } = await deps();
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => void calls.push(k);
      const res = await q.processObjectDeletionQueue({ leaseMs: 1000 });
      expect(calls).toHaveLength(0);
      expect(res.deleted).toBe(0);
      for (const id of ids) expect((await rowOf(id)).due).toBe(true);
    } finally {
      restore();
    }
  });

  it("a late finisher (lease lost to another worker) changes nothing", async () => {
    const keys = uniq("late", 2);
    const [slow, failing] = await queue(keys);
    const { q, restore } = await deps();
    try {
      q.objectDeletionDeps.deleteObject = async (k) => {
        // Another worker re-claimed the row meanwhile: its claim value replaces ours.
        await h.sql(
          `UPDATE object_storage_deletions
              SET next_attempt_at = now() + interval '9 minutes' WHERE storage_key = $1`,
          [k]
        );
        if (k === keys[1]) throw new Error("late failure");
      };
      const res = await q.processObjectDeletionQueue();
      expect(res.deleted).toBe(0);
      expect(res.failed).toBe(0);
      expect((await rowOf(slow)).status).toBe("pending"); // not deleted by the stale worker
      const f = await rowOf(failing);
      expect(f.attempts).toBe(0); // stale failure not recorded
      expect(f.last_error).toBeNull();
    } finally {
      restore();
    }
  });

  it("a restore between claim and delete keeps the object and drops the queue row", async () => {
    const bucket = new Map<string, Buffer>();
    const { __setObjectStoreForTests } = await import("../../server/services/fileStorage");
    const t = await h.createTenant();
    __setObjectStoreForTests({
      put: async (key, buffer) => (bucket.set(key, buffer), key),
      get: async (key) => (bucket.has(key) ? { buffer: bucket.get(key)! } : null),
      del: async (key) => void bucket.delete(key),
    });
    const r = await t.as.post(
      `/api/companies/${t.company.id}/report-delivery/subscriptions/owner-weekly-executive-delivery/queue`,
      {}
    );
    expect(r.status, r.text).toBe(201);
    const artifacts = await h.sql<{ id: string; storage_key: string; doc: unknown }>(
      `SELECT id, storage_key, to_jsonb(a) AS doc FROM company_report_delivery_artifacts a
        WHERE run_id = $1 ORDER BY id`,
      [r.body.run.id]
    );
    expect(artifacts).toHaveLength(2);
    const [first, second] = artifacts;
    await h.sql(`DELETE FROM company_report_delivery_artifacts WHERE run_id = $1`, [r.body.run.id]);
    // Both keys are queued; make `first` run first.
    await h.sql(
      `UPDATE object_storage_deletions SET next_attempt_at = ${PAST} - interval '1 hour'
        WHERE storage_key = $1`,
      [first.storage_key]
    );
    await h.sql(
      `UPDATE object_storage_deletions SET next_attempt_at = ${PAST}
        WHERE storage_key = $1`,
      [second.storage_key]
    );
    const { q, restore } = await deps();
    try {
      const real = q.objectDeletionDeps.deleteObject;
      q.objectDeletionDeps.deleteObject = async (k) => {
        if (k === first.storage_key) {
          // Both rows are claimed. A restore re-inserts the second artifact while the first
          // delete runs; the second must be re-checked immediately before its own delete.
          await h.sql(
            `INSERT INTO company_report_delivery_artifacts
             SELECT * FROM jsonb_populate_record(null::company_report_delivery_artifacts, $1::jsonb)`,
            [JSON.stringify(second.doc)]
          );
        }
        await real(k);
      };
      const res = await q.processObjectDeletionQueue();
      expect(res.stillReferenced).toBe(1);
      expect(bucket.has(second.storage_key)).toBe(true);
      expect(bucket.has(first.storage_key)).toBe(false);
      expect(
        await h.sql(`SELECT 1 FROM object_storage_deletions WHERE storage_key = $1`, [
          second.storage_key,
        ])
      ).toHaveLength(0);
    } finally {
      restore();
    }
  });
  it("a database error in the reference check is not a storage failure", async () => {
    const keys = uniq("dberr", 2);
    const ids = await queue(keys);
    const { q, restore } = await deps();
    const { pool } = await import("../../server/db");
    const realQuery = pool.query.bind(pool);
    const spy = vi
      .spyOn(pool, "query")
      .mockImplementation(((text: unknown, ...rest: unknown[]) =>
        typeof text === "string" && text.includes("FROM company_report_delivery_artifacts")
          ? Promise.reject(new Error("connection reset"))
          : (realQuery as (...a: unknown[]) => unknown)(text, ...rest)) as never);
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => void calls.push(k);
      await expect(q.processObjectDeletionQueue()).rejects.toThrow("connection reset");
      spy.mockRestore();
      expect(calls).toHaveLength(0);
      for (const id of ids) {
        const row = await rowOf(id);
        expect(row.attempts).toBe(0);
        expect(row.status).toBe("pending");
        expect(row.last_error).toBeNull();
      }
    } finally {
      spy.mockRestore();
      restore();
    }
  });

  it("a slow reference check that eats the lease stops before the delete", async () => {
    const [key] = uniq("slowcheck");
    const [id] = await queue([key]);
    const { q, restore } = await deps();
    try {
      const calls: string[] = [];
      q.objectDeletionDeps.deleteObject = async (k) => void calls.push(k);
      // Clock: plenty of lease at the first check, none left once the reference check is done.
      const clock = [0, 0, 1e9];
      q.objectDeletionDeps.nowMs = () => clock.shift() ?? 1e9;
      const res = await q.processObjectDeletionQueue();
      expect(calls).toHaveLength(0);
      expect(res.deleted).toBe(0);
      expect((await rowOf(id)).due).toBe(true);
    } finally {
      restore();
    }
  });
});
