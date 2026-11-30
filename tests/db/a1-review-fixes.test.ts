/**
 * A1 high-risk review fixes (server side):
 *  - the price resolver fails closed (503 PLAN_PRICES_UNAVAILABLE) when no price ever loaded, keeps
 *    the last snapshot on a failed reload, and a load in flight at an invalidation never stores
 *    pre-commit rows;
 *  - one Stripe price id belongs to one (plan, cycle) slot;
 *  - checkout verifies a price that was saved "not verified", and a Stripe price that includes tax
 *    is refused;
 *  - plan_prices cannot be truncated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tryPriceBook } from "../../shared/plan-prices";
import { defaultPriceBook } from "../../shared/plan-price-defaults";
import { useHarness } from "./harness";

const h = useHarness();
const stripe = vi.hoisted(() => ({
  createSession: vi.fn(),
  listSessions: vi.fn(),
  listSubscriptions: vi.fn(),
  retrievePrice: vi.fn(),
  createCustomer: vi.fn(),
  stripeKey: { value: "" },
}));

vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: stripe.createSession, list: stripe.listSessions } };
    subscriptions = { list: stripe.listSubscriptions };
    prices = { retrieve: stripe.retrievePrice };
    customers = { create: stripe.createCustomer };
  },
}));
// The key is read per call, so a test can start with no Stripe key (admin saves "not verified")
// and then configure one before checkout.
vi.mock("../../server/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/config/env")>();
  return {
    ...actual,
    getEnv: () => ({ ...actual.getEnv(), STRIPE_SECRET_KEY: stripe.stripeKey.value || undefined }),
  };
});

const resolver = () => import("../../server/services/billing/plan-prices");
const storageModule = () => import("../../server/storage");

const stripePrice = (over: Record<string, unknown> = {}) => ({
  id: "price_x",
  unit_amount: 6000,
  currency: "aed",
  active: true,
  recurring: { interval: "month", interval_count: 1 },
  ...over,
});

const body = (over: Record<string, unknown> = {}) => ({
  planId: "starter",
  billingCycle: "monthly",
  amountAed: 60,
  stripePriceId: "price_starter_m_v2",
  reason: "Price review",
  ...over,
});

beforeEach(async () => {
  vi.resetAllMocks();
  stripe.stripeKey.value = "fixture"; // getStripe() caches the client once configured
  stripe.listSessions.mockReturnValue([]);
  stripe.listSubscriptions.mockReturnValue([]);
  stripe.createSession.mockResolvedValue({ url: "https://checkout.example.test" });
  stripe.createCustomer.mockResolvedValue({ id: "cus_fixture" });
  (await resolver()).invalidatePlanPrices();
});
afterEach(async () => {
  vi.restoreAllMocks();
  (await resolver()).invalidatePlanPrices();
});

const stripeAdmin = (name: string) => h.createTenant({ name, isAdmin: true });

/** A price saved while Stripe was not configured: stored "not verified". */
const seedUnverified = async (
  planId: string,
  cycle: string,
  fils: number,
  stripePriceId: string
) => {
  await h.sql(
    `INSERT INTO plan_prices (plan_id, billing_cycle, amount_fils, stripe_price_id, reason)
     VALUES ($1, $2, $3, $4, 'seeded unverified')`,
    [planId, cycle, fils, stripePriceId]
  );
  (await resolver()).invalidatePlanPrices(); // the resolver caches rows for 60 s
};

describe("A1 review 3: the price resolver fails closed", () => {
  it("answers 503 PLAN_PRICES_UNAVAILABLE (catalog, checkout) when no price ever loaded and the read fails", async () => {
    const t = await h.createTenant({ name: "A1FailClosed" });
    const { resetPlanPricesForTests } = await resolver();
    const { storage } = await storageModule();
    resetPlanPricesForTests();
    const read = vi.spyOn(storage, "listPlanPrices").mockRejectedValue(new Error("db down"));

    const catalog = await h.anon.get("/api/billing/plans");
    expect(catalog.status, catalog.text).toBe(503);
    expect(catalog.body.code).toBe("PLAN_PRICES_UNAVAILABLE");
    // Not the defaults: nothing priced is in the response.
    expect(JSON.stringify(catalog.body)).not.toMatch(/"monthly":\s*55/);

    // An unrelated request is not failed by the price read.
    const subscription = await t.as.get(`/api/companies/${t.company.id}/billing/subscription`);
    expect(subscription.status, subscription.text).toBe(200);

    // Checkout and change-plan refuse rather than bill an env or default price.
    const checkout = await t.as.post(`/api/companies/${t.company.id}/billing/checkout`, {
      planId: "starter",
      billingCycle: "monthly",
    });
    expect(checkout.status, checkout.text).toBe(503);
    expect(checkout.body.code).toBe("PLAN_PRICES_UNAVAILABLE");
    expect(stripe.createSession).not.toHaveBeenCalled();

    // The database answers again: prices are served.
    read.mockRestore();
    const ok = await h.anon.get("/api/billing/plans");
    expect(ok.status, ok.text).toBe(200);
  });

  it("keeps serving the last snapshot (expired, not dropped) when a reload fails after an admin change", async () => {
    await seedUnverified("starter", "monthly", 6000, "price_ss_1");
    (await resolver()).invalidatePlanPrices();
    const loaded = await h.anon.get("/api/billing/plans");
    expect(loaded.body.plans.find((p: { id: string }) => p.id === "starter").pricing.monthly).toBe(
      60
    );

    const { invalidatePlanPrices } = await resolver();
    const { storage } = await storageModule();
    invalidatePlanPrices(); // what an admin change does: the snapshot is expired, not discarded
    vi.spyOn(storage, "listPlanPrices").mockRejectedValue(new Error("db down"));
    const stale = await h.anon.get("/api/billing/plans");
    expect(stale.status, stale.text).toBe(200);
    const starter = stale.body.plans.find((p: { id: string }) => p.id === "starter");
    expect(starter.pricing.monthly).toBe(60); // the last true price, not the default 55
    expect(starter.pricing.monthly).not.toBe(defaultPriceBook().starter.monthly);
  });

  it("a load in flight when invalidatePlanPrices() runs never stores the pre-commit rows", async () => {
    const { currentPrices, invalidatePlanPrices, resetPlanPricesForTests } = await resolver();
    const { storage } = await storageModule();
    resetPlanPricesForTests();
    const original = storage.listPlanPrices.bind(storage);
    let release!: (rows: Awaited<ReturnType<typeof original>>) => void;
    const slow = new Promise<Awaited<ReturnType<typeof original>>>((r) => (release = r));
    vi.spyOn(storage, "listPlanPrices")
      .mockImplementationOnce(() => slow) // the read that started before the commit
      .mockImplementation(original);

    const before = currentPrices(); // starts the slow (pre-commit) read
    await h.sql(
      `INSERT INTO plan_prices (plan_id, billing_cycle, amount_fils, stripe_price_id, reason)
       VALUES ('starter', 'monthly', 7700, 'price_inflight', 'committed while a read was in flight')`
    );
    invalidatePlanPrices(); // the admin change's invalidation
    release([]); // the old read finishes with rows that pre-date the commit

    const starter = (await before).find((p) => p.planId === "starter" && p.cycle === "monthly")!;
    expect(starter.amountAed).toBe(77);
    expect(starter.stripePriceId).toBe("price_inflight");
    expect(tryPriceBook()?.starter.monthly).toBe(77);
    const later = (await currentPrices()).find(
      (p) => p.planId === "starter" && p.cycle === "monthly"
    )!;
    expect(later.amountAed).toBe(77);
  });
});

describe("A1 review 4: one Stripe price id per plan and cycle", () => {
  it("refuses an id already recorded on another slot (history or env default) and allows the same slot", async () => {
    const admin = await stripeAdmin("A1StripeIdClash");
    const post = (over: Record<string, unknown>) => admin.as.post("/api/admin/pricing", body(over));

    stripe.retrievePrice.mockResolvedValueOnce(stripePrice({ id: "price_shared" }));
    expect((await post({ stripePriceId: "price_shared" })).status).toBe(201);

    // The same id on a different plan, and on the other cycle of the same plan, is refused.
    for (const other of [
      { planId: "professional", billingCycle: "monthly" },
      { planId: "starter", billingCycle: "yearly", amountAed: 700 },
    ]) {
      const refused = await post({ ...other, stripePriceId: "price_shared" });
      expect(refused.status, refused.text).toBe(422);
      expect(refused.body.code).toBe("PLAN_PRICE_STRIPE_ID_IN_USE");
    }

    // A new price for the same slot may reuse the id (a re-record is not a second slot).
    stripe.retrievePrice.mockResolvedValueOnce(
      stripePrice({ id: "price_shared", unit_amount: 6100 })
    );
    expect((await post({ amountAed: 61, stripePriceId: "price_shared" })).status).toBe(201);

    // An environment default id counts too.
    const { PLAN_PRICE_MAP } = await resolver();
    const saved = PLAN_PRICE_MAP.enterprise.yearly;
    PLAN_PRICE_MAP.enterprise.yearly = "price_env_enterprise_y";
    try {
      const env = await post({
        planId: "professional",
        billingCycle: "yearly",
        amountAed: 900,
        stripePriceId: "price_env_enterprise_y",
      });
      expect(env.status, env.text).toBe(422);
      expect(env.body.code).toBe("PLAN_PRICE_STRIPE_ID_IN_USE");
    } finally {
      PLAN_PRICE_MAP.enterprise.yearly = saved;
    }

    // Nothing was stored for a refused change; the id still maps to its one slot.
    const rows = await h.sql(
      `SELECT plan_id, billing_cycle FROM plan_prices WHERE stripe_price_id = 'price_shared'`
    );
    expect(rows).toHaveLength(2);
    const { planForStripePrice } = await resolver();
    expect(await planForStripePrice("price_shared")).toEqual({
      planId: "starter",
      billingCycle: "monthly",
    });
  });
});

describe("A1 review 5: checkout verifies a Stripe price saved as 'not verified'", () => {
  it("verifies at first checkout, and refuses a mismatch or a tax-inclusive price", async () => {
    const admin = await stripeAdmin("A1VerifyAtCheckout");
    const t = await h.createTenant({ name: "A1VerifyAtCheckoutTenant" });
    void admin;
    // Saved while Stripe was not configured: stored unverified.
    await seedUnverified("enterprise", "monthly", 17000, "price_vc_ent_m");
    const checkout = () =>
      t.as.post(`/api/companies/${t.company.id}/billing/checkout`, {
        planId: "enterprise",
        billingCycle: "monthly",
      });
    const release = () =>
      h.sql(`UPDATE companies SET stripe_first_checkout_expires_at = NULL WHERE id = $1`, [
        t.company.id,
      ]);

    // Stripe holds a different amount: refused, no session created.
    stripe.retrievePrice.mockResolvedValue(stripePrice({ unit_amount: 16900 }));
    const wrong = await checkout();
    expect(wrong.status, wrong.text).toBe(422);
    expect(wrong.body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");
    expect(stripe.createSession).not.toHaveBeenCalled();

    // A price that includes tax is not an excluding-VAT price.
    stripe.retrievePrice.mockResolvedValue(
      stripePrice({ unit_amount: 17000, tax_behavior: "inclusive" })
    );
    const inclusive = await checkout();
    expect(inclusive.status, inclusive.text).toBe(422);
    expect(inclusive.body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    // A matching, tax-exclusive price goes through.
    stripe.retrievePrice.mockResolvedValue(
      stripePrice({ unit_amount: 17000, tax_behavior: "exclusive" })
    );
    await release();
    const ok = await checkout();
    expect(ok.status, ok.text).toBe(200);
    expect(stripe.retrievePrice).toHaveBeenLastCalledWith("price_vc_ent_m");
    expect(stripe.createSession).toHaveBeenCalledOnce();
  });

  it("the admin save refuses a tax-inclusive price (and unspecified when automatic tax is on)", async () => {
    const admin = await stripeAdmin("A1TaxBehaviour");
    stripe.retrievePrice.mockResolvedValue(stripePrice({ tax_behavior: "inclusive" }));
    const refused = await admin.as.post("/api/admin/pricing", body());
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("PLAN_PRICE_STRIPE_MISMATCH");

    process.env.STRIPE_AUTOMATIC_TAX = "true";
    try {
      stripe.retrievePrice.mockResolvedValue(stripePrice({ tax_behavior: "unspecified" }));
      expect((await admin.as.post("/api/admin/pricing", body())).status).toBe(422);
      stripe.retrievePrice.mockResolvedValue(stripePrice({ tax_behavior: "exclusive" }));
      expect((await admin.as.post("/api/admin/pricing", body())).status).toBe(201);
    } finally {
      delete process.env.STRIPE_AUTOMATIC_TAX;
    }
  });
});

describe("A1 review 6: plan_prices is append-only, TRUNCATE included", () => {
  it("rejects TRUNCATE at the database", async () => {
    await seedUnverified("einvoice", "yearly", 99000, "price_truncate_1");
    const before = await h.sql(`SELECT 1 FROM plan_prices`);
    await expect(h.sql(`TRUNCATE plan_prices`)).rejects.toThrow(/append-only/);
    expect(await h.sql(`SELECT 1 FROM plan_prices`)).toHaveLength(before.length);
  });
});
