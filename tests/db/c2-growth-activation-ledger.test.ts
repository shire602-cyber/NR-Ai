/**
 * C2 paid-activation ledger: one firm -> one consenting client company -> one cleared payment ->
 * one first eligible action => exactly ONE activation, under replay and in either order.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const MONTH = "2026-12";
const T = (d: string) => new Date(`2026-12-${d}T08:00:00Z`);

async function svc() {
  return import("../../server/services/growth/activation-ledger");
}

async function seedFirmClient(name: string) {
  const tenant = await h.createTenant({ name });
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status) VALUES ($1, $2, 'active') RETURNING id`,
    [`Firm ${name}`, `firm-${name.toLowerCase()}-${Date.now()}`]
  );
  await h.sql(`INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now())`, [
    tenant.company.id,
    firm.id,
  ]);
  return { tenant, firmId: firm.id, companyId: tenant.company.id };
}

const payment = (companyId: string, ref: string, at: Date) => ({
  idempotencyKey: `payment_cleared:stripe:${ref}`,
  eventType: "payment_cleared" as const,
  companyId,
  source: "stripe",
  sourceRef: ref,
  occurredAt: at,
});
const action = (companyId: string, at: Date) => ({
  idempotencyKey: `first_action:${companyId}`,
  eventType: "first_eligible_action" as const,
  companyId,
  source: "invoice_issued",
  sourceRef: "inv-1",
  occurredAt: at,
});

async function activationRows(companyId: string) {
  return h.sql(`SELECT * FROM growth_entity_activations WHERE company_id = $1`, [companyId]);
}

describe("C2 growth activation ledger", () => {
  it("[C2] payment then action, each replayed twice -> exactly one activation", async () => {
    const { recordGrowthEvent, countMonthlyActivations } = await svc();
    const { companyId, firmId } = await seedFirmClient("C2Fwd");
    const p = payment(companyId, "in_fwd", T("02"));
    const a = action(companyId, T("03"));
    expect((await recordGrowthEvent(p)).inserted).toBe(true);
    expect((await recordGrowthEvent(p)).inserted).toBe(false);
    expect((await activationRows(companyId)).length).toBe(0);
    expect((await recordGrowthEvent(a)).activated).toBe(true);
    expect((await recordGrowthEvent(a)).inserted).toBe(false);
    expect((await recordGrowthEvent(a)).activated).toBe(false);
    const rows = await activationRows(companyId);
    expect(rows.length).toBe(1);
    expect(rows[0].cohort).toBe("new");
    expect(rows[0].firm_id).toBe(firmId);
    expect(new Date(rows[0].activated_at).getTime()).toBe(T("03").getTime());
    const count = await countMonthlyActivations(MONTH);
    expect(count.state === "ok" && count.new).toBe(1);
    const events = await h.sql(`SELECT 1 FROM growth_entity_events WHERE company_id = $1`, [
      companyId,
    ]);
    expect(events.length).toBe(2);
  });

  it("[C2] action then payment (reverse order) -> exactly one activation, month count +1", async () => {
    const { recordGrowthEvent, countMonthlyActivations } = await svc();
    const { companyId } = await seedFirmClient("C2Rev");
    const before = await countMonthlyActivations(MONTH);
    const p = payment(companyId, "in_rev", T("06"));
    const a = action(companyId, T("04"));
    await recordGrowthEvent(a);
    await recordGrowthEvent(a);
    await recordGrowthEvent(p);
    await recordGrowthEvent(p);
    await recordGrowthEvent(a);
    expect((await activationRows(companyId)).length).toBe(1);
    const after = await countMonthlyActivations(MONTH);
    if (before.state !== "ok" || after.state !== "ok") throw new Error("expected ok");
    expect(after.total - before.total).toBe(1);
  });

  it("[C2] two users of one company still activate once; concurrent writers do not duplicate", async () => {
    const { recordGrowthEvent } = await svc();
    const { companyId, tenant } = await seedFirmClient("C2Users");
    const second = await h.createSecondTenant({ name: "C2UsersB" });
    await h.sql(
      `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')`,
      [companyId, second.user.id]
    );
    await Promise.all([
      recordGrowthEvent({ ...action(companyId, T("05")), actor: tenant.user.id }),
      recordGrowthEvent({ ...action(companyId, T("05")), actor: second.user.id }),
      recordGrowthEvent(payment(companyId, "in_users", T("04"))),
      recordGrowthEvent(payment(companyId, "in_users", T("04"))),
    ]);
    expect((await activationRows(companyId)).length).toBe(1);
    const evs = await h.sql(`SELECT 1 FROM growth_entity_events WHERE company_id = $1`, [
      companyId,
    ]);
    expect(evs.length).toBe(2);
  });

  it("[C2] excluded event types alone never activate or count", async () => {
    const { recordGrowthEvent, recomputeActivationsFromLedger } = await svc();
    const { companyId } = await seedFirmClient("C2Excl");
    for (const t of [
      "trial_started",
      "sandbox_activity",
      "staff_demo",
      "imported_history",
    ] as const) {
      await recordGrowthEvent({
        idempotencyKey: `${t}:${companyId}`,
        eventType: t,
        companyId,
        source: "test",
        occurredAt: T("07"),
      });
    }
    await recordGrowthEvent(payment(companyId, "in_excl", T("07")));
    expect((await activationRows(companyId)).length).toBe(0);
    expect(await recomputeActivationsFromLedger(companyId)).toBe(0);
  });

  it("[C2] baseline company is counted under adoption, not new; recompute is idempotent", async () => {
    const {
      recordGrowthEvent,
      freezeGrowthBaseline,
      countMonthlyActivations,
      recomputeActivationsFromLedger,
    } = await svc();
    const { companyId } = await seedFirmClient("C2Base");
    await freezeGrowthBaseline([companyId]);
    const before = await countMonthlyActivations(MONTH);
    await recordGrowthEvent(payment(companyId, "in_base", T("08")));
    await recordGrowthEvent(action(companyId, T("08")));
    const rows = await activationRows(companyId);
    expect(rows.length).toBe(1);
    expect(rows[0].cohort).toBe("adoption");
    const after = await countMonthlyActivations(MONTH);
    if (before.state !== "ok" || after.state !== "ok") throw new Error("expected ok");
    expect(after.adoption - before.adoption).toBe(1);
    expect(after.new).toBe(before.new);
    expect(await recomputeActivationsFromLedger()).toBe(0);
  });

  it("[C2] unavailable source is explicit, not 0; Dubai month boundary applies", async () => {
    const { countMonthlyActivations, recordGrowthEvent } = await svc();
    const r = await countMonthlyActivations(MONTH, { unavailableSources: ["stripe"] });
    expect(r).toEqual({ state: "unavailable", month: MONTH, unavailableSources: ["stripe"] });
    // 2026-12-31T21:00Z is 1 Jan 2027 01:00 in Dubai -> counted in 2027-01, not 2026-12.
    const { companyId } = await seedFirmClient("C2Edge");
    const edge = new Date("2026-12-31T21:00:00Z");
    const dec = await countMonthlyActivations(MONTH);
    await recordGrowthEvent(payment(companyId, "in_edge", edge));
    await recordGrowthEvent(action(companyId, edge));
    const decAfter = await countMonthlyActivations(MONTH);
    const jan = await countMonthlyActivations("2027-01");
    expect(decAfter).toEqual(dec);
    expect(jan.state === "ok" && jan.new).toBe(1);
  });

  it("[C2] events are append-only (UPDATE rejected)", async () => {
    const { recordGrowthEvent } = await svc();
    const { companyId } = await seedFirmClient("C2Append");
    await recordGrowthEvent(payment(companyId, "in_append", T("09")));
    await expect(
      h.sql(`UPDATE growth_entity_events SET source = 'x' WHERE company_id = $1`, [companyId])
    ).rejects.toThrow();
  });

  it("[C2] internal endpoint: NR admin sees counts + drilldown; customer owner and anon are refused", async () => {
    const { recordGrowthEvent } = await svc();
    const { companyId, tenant } = await seedFirmClient("C2Api");
    await recordGrowthEvent(payment(companyId, "in_api", T("10")));
    await recordGrowthEvent(action(companyId, T("11")));
    const url = `/api/internal/growth/activations?month=${MONTH}`;
    expect((await h.anon.get(url)).status).toBe(401);
    expect([403, 404]).toContain((await tenant.as.get(url)).status);
    const admin = await h.createTenant({ name: "C2Admin", isAdmin: true });
    const ok = await admin.as.get(url);
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.counts.state).toBe("ok");
    const row = ok.body.activations.find((r: any) => r.companyId === companyId);
    expect(row.cohort).toBe("new");
    expect(row.payment.source).toBe("stripe");
    expect(row.payment.sourceRef).toBe("in_api");
    expect(row.action.source).toBe("invoice_issued");
    expect((await admin.as.get("/api/internal/growth/activations?month=bad")).status).toBe(400);
  });
});
