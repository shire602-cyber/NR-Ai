/**
 * T-651: settle() and resetDraftFields write the batch status as a compare-and-set. A batch that
 * moved on between load and settle keeps its new status and the caller gets BATCH_STATE_CHANGED.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const mig = (t: Tenant) => `/api/companies/${t.company.id}/migrations`;

async function newBatch(t: Tenant) {
  const r = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: dubaiToday(),
    estimatedHours: 4,
    implementationOwnerUserId: t.user.id,
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

const statusOf = async (id: string) =>
  (await h.sql<{ status: string }>(`SELECT status FROM migration_batches WHERE id = $1`, [id]))[0]
    .status;

describe("T-651 migration batch status compare-and-set", () => {
  it("settles an editable batch on the normal path", async () => {
    const t = await h.createTenant();
    const b = await newBatch(t);
    const { loadBatch, refreshBatch, settle } =
      await import("../../server/services/migration-factory/service");
    const batch = await loadBatch(t.company.id, b.id);
    const state = await refreshBatch(batch);
    const out = await settle(batch, state, "mapping");
    expect(out.status).toBe("mapping");
    expect(await statusOf(b.id)).toBe("mapping");
  });

  it("throws BATCH_STATE_CHANGED and keeps the advanced status", async () => {
    const t = await h.createTenant();
    const b = await newBatch(t);
    const { loadBatch, refreshBatch, settle } =
      await import("../../server/services/migration-factory/service");
    const batch = await loadBatch(t.company.id, b.id);
    const state = await refreshBatch(batch);
    await h.sql(`UPDATE migration_batches SET status = 'approved' WHERE id = $1`, [b.id]);
    await expect(settle(batch, state, "mapping")).rejects.toMatchObject({
      code: "BATCH_STATE_CHANGED",
      statusCode: 409,
    });
    expect(await statusOf(b.id)).toBe("approved");
  });
});
