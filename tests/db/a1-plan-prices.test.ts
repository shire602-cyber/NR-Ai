/**
 * A1: the admin Pricing panel. Plan prices live in plan_prices (append-only, audited); the one
 * resolver (server/services/billing/plan-prices.ts) feeds the public catalog, the subscription
 * page and every other reader. This file runs with no Stripe key (ids are stored "not verified");
 * tests/db/a1-plan-prices-stripe.test.ts covers checkout, webhooks and Stripe verification.
 */
import { describe, expect, it } from "vitest";
import { defaultPriceBook } from "../../shared/plan-price-defaults";
import { useHarness } from "./harness";

const h = useHarness();

type PlanRow = {
  id: string;
  pricing: { monthly: number | null; yearly: number | null } | null;
};
const planRow = (body: { plans: PlanRow[] }, id: string) => body.plans.find((p) => p.id === id)!;

async function resolver() {
  return import("../../server/services/billing/plan-prices");
}

const change = (over: Record<string, unknown> = {}) => ({
  planId: "starter",
  billingCycle: "monthly",
  amountAed: "60",
  stripePriceId: "price_starter_monthly_v2",
  reason: "Spring pricing review",
  ...over,
});

describe("A1 admin pricing: access", () => {
  it("is for platform admins only (tenant users and anonymous callers are refused)", async () => {
    const tenant = await h.createTenant({ name: "A1PriceTenant" });
    const admin = await h.createTenant({ name: "A1PriceAdminGate", isAdmin: true });
    for (const call of [
      () => tenant.as.get("/api/admin/pricing"),
      () => tenant.as.get("/api/admin/pricing/history?planId=starter&billingCycle=monthly"),
      () => tenant.as.post("/api/admin/pricing", change()),
    ]) {
      const r = await call();
      expect(r.status, r.text).toBe(403);
    }
    expect((await h.anon.get("/api/admin/pricing")).status).toBe(401);
    expect([401, 403]).toContain((await h.anon.post("/api/admin/pricing", change())).status);
    const ok = await admin.as.get("/api/admin/pricing");
    expect(ok.status, ok.text).toBe(200);
    // Practice has no row to edit: it is a quote.
    expect(ok.body.prices.map((p: { planId: string }) => p.planId)).not.toContain("practice");
  });

  it("validates the body: strict keys, reason, amount, cycle and the Stripe price id rules", async () => {
    const admin = await h.createTenant({ name: "A1PriceValidate", isAdmin: true });
    const post = (over: Record<string, unknown>) =>
      admin.as.post("/api/admin/pricing", change(over));
    expect((await post({ reason: "" })).status).toBe(400);
    expect((await post({ reason: undefined })).status).toBe(400);
    expect((await post({ planId: "practice" })).status).toBe(400);
    expect((await post({ planId: "free" })).status).toBe(400);
    expect((await post({ extra: 1 })).status).toBe(400);
    expect((await post({ stripePriceId: "not-a-price-id" })).status).toBe(400);
    const wrongCycle = await post({ planId: "einvoice", billingCycle: "monthly" });
    expect(wrongCycle.status).toBe(422);
    expect(wrongCycle.body.code).toBe("PLAN_PRICE_INVALID_CYCLE");
    const tooPrecise = await post({ amountAed: "60.555" });
    expect(tooPrecise.body.code).toBe("PLAN_PRICE_INVALID_AMOUNT");
    expect((await post({ amountAed: 0 })).body.code).toBe("PLAN_PRICE_INVALID_AMOUNT");
    expect((await post({ amountAed: -5 })).body.code).toBe("PLAN_PRICE_INVALID_AMOUNT");
    const noStripe = await post({ stripePriceId: undefined });
    expect(noStripe.status).toBe(422);
    expect(noStripe.body.code).toBe("PLAN_PRICE_STRIPE_ID_REQUIRED");
    // Managed is display-only: no Stripe price allowed.
    const managedStripe = await post({ planId: "managed", stripePriceId: "price_managed_1" });
    expect(managedStripe.body.code).toBe("PLAN_PRICE_STRIPE_ID_NOT_ALLOWED");
    const past = await post({ effectiveFrom: "2020-01-01T00:00:00.000Z" });
    expect(past.body.code).toBe("PLAN_PRICE_PAST_EFFECTIVE_DATE");
    const rows = await h.sql(`SELECT count(*)::int AS n FROM plan_prices`);
    expect(rows[0]).toMatchObject({ n: 0 });
  });
});

describe("A1 admin pricing: a change reaches every reader, audited, with history", () => {
  it("starts from the defaults, then a change shows in the catalog, the panel and history", async () => {
    const admin = await h.createTenant({ name: "A1PriceChange", isAdmin: true });
    const before = await h.anon.get("/api/billing/plans");
    const defaults = defaultPriceBook();
    expect(planRow(before.body, "starter").pricing).toMatchObject({
      monthly: defaults.starter.monthly,
      yearly: defaults.starter.yearly,
    });

    const res = await admin.as.post("/api/admin/pricing", change({ amountAed: "60.50" }));
    expect(res.status, res.text).toBe(201);
    expect(res.body).toMatchObject({
      planId: "starter",
      billingCycle: "monthly",
      amountFils: 6050,
      stripePriceId: "price_starter_monthly_v2",
      // No Stripe key in this file: stored, not verified.
      stripeVerification: "not_verified",
      previous: { amountFils: defaults.starter.monthly * 100 },
    });

    // Public catalog (pricing page, compare table, savings calculator) sees it at once.
    const after = await h.anon.get("/api/billing/plans");
    expect(planRow(after.body, "starter").pricing).toMatchObject({
      monthly: 60.5,
      yearly: defaults.starter.yearly,
    });
    expect(JSON.stringify(after.body)).not.toContain("price_starter_monthly_v2");

    // The panel: current price and the Stripe id (admins only).
    const panel = await admin.as.get("/api/admin/pricing");
    const row = panel.body.prices.find(
      (p: { planId: string; cycle: string }) => p.planId === "starter" && p.cycle === "monthly"
    );
    expect(row).toMatchObject({
      amountFils: 6050,
      stripePriceId: "price_starter_monthly_v2",
      stripeVerified: false,
      source: "database",
      checkout: true,
    });
    expect(panel.body.stripeConfigured).toBe(false);

    // History: who, when, old to new, reason.
    const second = await admin.as.post(
      "/api/admin/pricing",
      change({ amountAed: 65, stripePriceId: "price_starter_monthly_v3", reason: "Second change" })
    );
    expect(second.status, second.text).toBe(201);
    const hist = await admin.as.get(
      "/api/admin/pricing/history?planId=starter&billingCycle=monthly"
    );
    expect(hist.status, hist.text).toBe(200);
    expect(hist.body).toHaveLength(2);
    expect(hist.body[0]).toMatchObject({
      amountFils: 6500,
      previousAmountFils: 6050,
      reason: "Second change",
      createdByEmail: admin.user.email,
      createdBy: admin.user.id,
    });
    expect(hist.body[1]).toMatchObject({ amountFils: 6050, reason: "Spring pricing review" });
    expect(
      (await admin.as.get("/api/admin/pricing/history?planId=practice&billingCycle=monthly")).status
    ).toBe(404);
  });

  it("audits every change in the same transaction (actor, old and new, reason)", async () => {
    const admin = await h.createTenant({ name: "A1PriceAudit", isAdmin: true });
    const res = await admin.as.post(
      "/api/admin/pricing",
      change({
        planId: "professional",
        amountAed: 99,
        stripePriceId: "price_professional_monthly_v2",
      })
    );
    expect(res.status, res.text).toBe(201);
    const audit = await h.sql<{ user_id: string; details: string; resource_id: string }>(
      `SELECT user_id, details, resource_id FROM audit_logs WHERE action = 'billing.plan_price_set' AND resource_id = $1`,
      [res.body.id]
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe(admin.user.id);
    const details =
      typeof audit[0].details === "string" ? JSON.parse(audit[0].details) : audit[0].details;
    expect(details.reason).toBe("Spring pricing review");
    expect(details.before).toMatchObject({ planId: "professional", source: "default" });
    expect(details.after).toMatchObject({
      amountFils: 9900,
      stripePriceId: "price_professional_monthly_v2",
    });
  });

  it("the subscription page data carries the changed price of the chosen plan", async () => {
    const admin = await h.createTenant({ name: "A1PriceSubAdmin", isAdmin: true });
    const t = await h.createTenant({ name: "A1PriceSubTenant" });
    await h.sql(
      `UPDATE subscriptions SET chosen_plan_id = 'enterprise', chosen_billing_cycle = 'yearly'
        WHERE company_id = $1`,
      [t.company.id]
    );
    const read = async () =>
      (await t.as.get(`/api/companies/${t.company.id}/billing/subscription`)).body.entitlement
        .chosenPlan.price;
    expect(await read()).toBe(defaultPriceBook().enterprise.yearly);
    const r = await admin.as.post(
      "/api/admin/pricing",
      change({
        planId: "enterprise",
        billingCycle: "yearly",
        amountAed: 2100,
        stripePriceId: "price_enterprise_yearly_v2",
      })
    );
    expect(r.status, r.text).toBe(201);
    expect(await read()).toBe(2100);
  });

  it("Managed is an editable display price with no Stripe price; E-invoicing is yearly only", async () => {
    const admin = await h.createTenant({ name: "A1PriceManaged", isAdmin: true });
    const m = await admin.as.post(
      "/api/admin/pricing",
      change({ planId: "managed", stripePriceId: undefined, amountAed: 550 })
    );
    expect(m.status, m.text).toBe(201);
    const e = await admin.as.post(
      "/api/admin/pricing",
      change({
        planId: "einvoice",
        billingCycle: "yearly",
        amountAed: 1000,
        stripePriceId: "price_einvoice_yearly_v2",
      })
    );
    expect(e.status, e.text).toBe(201);
    const cat = await h.anon.get("/api/billing/plans");
    expect(planRow(cat.body, "managed").pricing).toMatchObject({ monthly: 550 });
    expect(planRow(cat.body, "einvoice").pricing).toMatchObject({ monthly: null, yearly: 1000 });
    expect(planRow(cat.body, "practice").pricing).toBeNull();
    const panel = await admin.as.get("/api/admin/pricing");
    // Warnings list only plan and cycle slots that can be bought: a missing Stripe price id, or
    // (no Stripe key here) an id that was stored without being checked. Managed is never listed.
    const warned = Object.fromEntries(
      panel.body.warnings.map((w: { planId: string; cycle: string; code: string }) => [
        `${w.planId}:${w.cycle}`,
        w.code,
      ])
    );
    expect(warned["managed:monthly"]).toBeUndefined();
    expect(warned["einvoice:yearly"]).toBe("STRIPE_NOT_VERIFIED");
    expect(warned["professional:yearly"]).toBe("NO_STRIPE_PRICE_ID");
  });
});

describe("A1 admin pricing: effective dates and the append-only guarantee", () => {
  it("a future-dated price takes effect only at its date (no invalidation needed)", async () => {
    const admin = await h.createTenant({ name: "A1PriceFuture", isAdmin: true });
    const { currentPrice } = await resolver();
    const before = defaultPriceBook().professional.yearly;
    const at = new Date(Date.now() + 2500);
    const r = await admin.as.post(
      "/api/admin/pricing",
      change({
        planId: "professional",
        billingCycle: "yearly",
        amountAed: 1111,
        stripePriceId: "price_professional_yearly_future",
        effectiveFrom: at.toISOString(),
      })
    );
    expect(r.status, r.text).toBe(201);
    const now1 = await h.anon.get("/api/billing/plans");
    expect(planRow(now1.body, "professional").pricing?.yearly).toBe(before);
    const panel = await admin.as.get("/api/admin/pricing");
    const row = panel.body.prices.find(
      (p: { planId: string; cycle: string }) => p.planId === "professional" && p.cycle === "yearly"
    );
    expect(row.nextChange).toMatchObject({ amountFils: 111_100 });
    await new Promise((resolve) => setTimeout(resolve, at.getTime() - Date.now() + 600));
    const later = await h.anon.get("/api/billing/plans");
    expect(planRow(later.body, "professional").pricing?.yearly).toBe(1111);
    expect((await currentPrice("professional", "yearly"))?.stripePriceId).toBe(
      "price_professional_yearly_future"
    );
  });

  it("plan_prices rejects UPDATE and DELETE at the database", async () => {
    const admin = await h.createTenant({ name: "A1PriceAppendOnly", isAdmin: true });
    const r = await admin.as.post(
      "/api/admin/pricing",
      change({ planId: "enterprise", stripePriceId: "price_enterprise_monthly_v2" })
    );
    expect(r.status, r.text).toBe(201);
    await expect(
      h.sql(`UPDATE plan_prices SET amount_fils = 1 WHERE id = $1`, [r.body.id])
    ).rejects.toThrow(/append-only/);
    await expect(h.sql(`DELETE FROM plan_prices WHERE id = $1`, [r.body.id])).rejects.toThrow(
      /append-only/
    );
    const still = await h.sql(`SELECT amount_fils FROM plan_prices WHERE id = $1`, [r.body.id]);
    expect(still).toHaveLength(1);
  });

  it("the same effective moment resolves to the later row, and history is never rewritten", async () => {
    const { computeCurrent } = await resolver();
    const t0 = new Date("2030-01-01T00:00:00Z");
    const mk = (n: number, created: string) =>
      ({
        id: String(n),
        planId: "starter",
        billingCycle: "monthly",
        amountFils: n * 100,
        currency: "AED",
        stripePriceId: `price_${n}`,
        stripeVerified: false,
        effectiveFrom: t0,
        createdBy: null,
        createdByEmail: null,
        reason: "x",
        createdAt: new Date(created),
      }) as never;
    const current = computeCurrent(
      [mk(70, "2030-01-01T00:00:00Z"), mk(71, "2030-01-01T00:00:05Z")],
      new Date("2030-02-01T00:00:00Z")
    );
    const starter = current.find((c) => c.planId === "starter" && c.cycle === "monthly")!;
    expect(starter.amountFils).toBe(7100);
    expect(starter.stripePriceId).toBe("price_71");
  });
});
