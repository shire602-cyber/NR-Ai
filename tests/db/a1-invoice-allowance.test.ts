/**
 * A1: the monthly accounting-invoice allowance of the plans that define one (Starter: 200),
 * enforced where invoices are written (server/services/billing/invoice-quota.ts), not just on one
 * route. There is no Free plan: a company past its trial with no paid plan is read-only.
 *
 *   - Starter: the 200th invoice of the Dubai month is created, the 201st is a 402
 *     INVOICE_LIMIT_REACHED;
 *   - a retry of the 200th with the same Idempotency-Key returns the same invoice and uses no slot;
 *   - two concurrent creates at 199 give exactly one success;
 *   - credit/debit notes, imports and last month's invoices do not count;
 *   - the trial, Professional, Practice and Managed are unlimited; firm-billed books are not metered;
 *   - cash sales (another write path) hit the same boundary;
 *   - a company past its trial with no plan is read-only (402 PLAN_REQUIRED), exactly as before A1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

const LIMIT = 200;
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const draft = (customerName = "Allowance Customer") => ({
  customerName,
  date: dubaiToday(),
  lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
});

const starterTenant = () => h.createTenant({ planId: "starter" });

/** Insert `n` invoice rows created now (cheap way to reach the limit without 199 API calls). */
async function seed(
  t: Tenant,
  n: number,
  opts: { type?: string; source?: string; createdAt?: string; prefix?: string } = {}
) {
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, invoice_type, source, created_at)
     SELECT $1, $2 || '-' || g, 'Seed', now(), $3, $4, COALESCE($5::timestamp, now())
       FROM generate_series(1, $6::int) g`,
    [
      t.company.id,
      opts.prefix ?? "SEED",
      opts.type ?? "invoice",
      opts.source ?? "app",
      opts.createdAt ?? null,
      n,
    ]
  );
}

async function usage(t: Tenant) {
  const r = await t.as.get(`${base(t)}/billing/usage`);
  return r.body.usage.invoices as { used: number; limit: number };
}

describe("A1 Starter invoice allowance (200 a month)", () => {
  it("the 200th invoice is created and the 201st is refused with a localisable 402", async () => {
    const t = await starterTenant();
    await seed(t, LIMIT - 1);
    const last = await t.as.post(`${base(t)}/invoices`, draft("The 200th"));
    expect(last.status, last.text).toBe(200);
    expect((await usage(t)).used).toBe(LIMIT);

    const over = await t.as.post(`${base(t)}/invoices`, draft("The 201st"));
    expect(over.status, over.text).toBe(402);
    expect(over.body).toMatchObject({
      code: "INVOICE_LIMIT_REACHED",
      details: { resource: "invoices", used: LIMIT, limit: LIMIT, currentTier: "starter" },
    });
    // Nothing was created and no number was burnt by the refusal.
    expect((await usage(t)).used).toBe(LIMIT);
    const rows = await h.sql(
      `SELECT 1 FROM invoices WHERE company_id = $1 AND customer_name = $2`,
      [t.company.id, "The 201st"]
    );
    expect(rows).toHaveLength(0);
  });

  it("a retry of the last allowed invoice with the same Idempotency-Key consumes no second slot", async () => {
    const t = await starterTenant();
    await seed(t, LIMIT - 1);
    const key = "retry-key-last-slot-0001";
    const first = await t.as.post(`${base(t)}/invoices`, draft("Retried"), {
      headers: { "Idempotency-Key": key },
    });
    expect(first.status, first.text).toBe(200);

    const retry = await t.as.post(`${base(t)}/invoices`, draft("Retried"), {
      headers: { "Idempotency-Key": key },
    });
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.number).toBe(first.body.number);
    expect(retry.headers.get("idempotent-replay")).toBe("true");
    expect((await usage(t)).used).toBe(LIMIT);

    // A genuinely new request (another key, or none) is the 201st.
    const other = await t.as.post(`${base(t)}/invoices`, draft("Another"), {
      headers: { "Idempotency-Key": "a-different-key-0002" },
    });
    expect(other.status).toBe(402);
    const bare = await t.as.post(`${base(t)}/invoices`, draft("No key"));
    expect(bare.status).toBe(402);
  });

  it("a stale idempotency claim (its invoice was deleted) never replays; the key then works again", async () => {
    const t = await starterTenant();
    const key = "stale-claim-key-00001";
    const first = await t.as.post(`${base(t)}/invoices`, draft("Stale one"), {
      headers: { "Idempotency-Key": key },
    });
    expect(first.status, first.text).toBe(200);
    expect((await t.as.delete(`/api/invoices/${first.body.id}`)).status).toBe(200);
    const again = await t.as.post(`${base(t)}/invoices`, draft("Stale two"), {
      headers: { "Idempotency-Key": key },
    });
    expect(again.status, again.text).toBe(200);
    expect(again.body.id).not.toBe(first.body.id);
    expect(again.headers.get("idempotent-replay")).toBeNull();
    const replay = await t.as.post(`${base(t)}/invoices`, draft("Stale two"), {
      headers: { "Idempotency-Key": key },
    });
    expect(replay.body.id).toBe(again.body.id);
  });

  it("two concurrent creates at the last slot give exactly one 200 and one 402", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await starterTenant();
    await seed(t, LIMIT - 1);
    const [a, b] = await Promise.all([
      t.as.post(`${base(t)}/invoices`, draft("Race A"), {
        headers: { "Idempotency-Key": "race-key-a-000001" },
      }),
      t.as.post(`${base(t)}/invoices`, draft("Race B"), {
        headers: { "Idempotency-Key": "race-key-b-000002" },
      }),
    ]);
    expect([a.status, b.status].sort(), `${a.text} ${b.text}`).toEqual([200, 402]);
    expect((await usage(t)).used).toBe(LIMIT);
  });

  it("credit notes, debit notes and imports do not count; last month's invoices do not count", async () => {
    const t = await starterTenant();
    await seed(t, 10, { type: "credit_note", prefix: "CN" });
    await seed(t, 5, { type: "debit_note", prefix: "DN" });
    await seed(t, 40, { source: "import", prefix: "IMP" });
    await seed(t, 30, {
      createdAt: new Date(Date.now() - 45 * 86_400_000).toISOString(),
      prefix: "OLD",
    });
    expect((await usage(t)).used).toBe(0);
    await seed(t, LIMIT - 1);
    const ok = await t.as.post(`${base(t)}/invoices`, draft());
    expect(ok.status, ok.text).toBe(200);
  });

  it("deleting a draft frees its slot", async () => {
    const t = await starterTenant();
    await seed(t, LIMIT - 1);
    const last = await t.as.post(`${base(t)}/invoices`, draft("Draft to drop"));
    expect(last.status, last.text).toBe(200);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(402);
    const del = await t.as.delete(`/api/invoices/${last.body.id}`);
    expect(del.status, del.text).toBe(200);
    expect((await t.as.post(`${base(t)}/invoices`, draft("Again"))).status).toBe(200);
  });

  it("a cash sale is another write path and hits the same allowance", async () => {
    const t = await starterTenant();
    await seed(t, LIMIT);
    const bank = await t.as.post(`${base(t)}/bank-accounts`, { nameEn: "Bank", bankName: "Bank" });
    expect(bank.status, bank.text).toBe(201);
    const sale = await t.as.post(`${base(t)}/cash-sales`, {
      ...draft("Walk-in"),
      paymentAccountId: bank.body.glAccountId,
    });
    expect(sale.status, sale.text).toBe(402);
    expect(sale.body.code).toBe("INVOICE_LIMIT_REACHED");
  });
});

describe("A1 other packages follow their own allowance", () => {
  it("the trial is not capped", async () => {
    const t = await h.createTenant();
    await seed(t, LIMIT + 25);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(200);
  });

  it("Professional, Practice and Managed are unlimited", async () => {
    for (const planId of ["professional", "practice", "managed"]) {
      const t = await h.createTenant({ planId });
      await seed(t, LIMIT + 50);
      expect((await t.as.post(`${base(t)}/invoices`, draft())).status, planId).toBe(200);
    }
  });

  it("with enforcement off nothing is refused (development and test default)", async () => {
    vi.stubEnv("BILLING_ENFORCEMENT", "false");
    const t = await starterTenant();
    await seed(t, LIMIT + 30);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(200);
  });

  it("another tenant's invoices never count against this company", async () => {
    const a = await starterTenant();
    const b = await starterTenant();
    await seed(a, LIMIT);
    expect((await b.as.post(`${base(b)}/invoices`, draft())).status).toBe(200);
  });
});

describe("A1 a company past its trial with no plan stays read-only (no Free plan)", () => {
  it("writes are refused with 402 PLAN_REQUIRED, reads still work", async () => {
    const t = await h.createTenant();
    await h.sql(
      `UPDATE subscriptions SET created_at = now() - interval '90 days',
              trial_ends_at = now() - interval '76 days' WHERE company_id = $1`,
      [t.company.id]
    );
    const refused = await t.as.post(`${base(t)}/invoices`, draft());
    expect(refused.status, refused.text).toBe(402);
    expect(refused.body.code).toBe("PLAN_REQUIRED");
    expect((await t.as.get(`${base(t)}/invoices`)).status).toBe(200);
    const sub = await t.as.get(`${base(t)}/billing/subscription`);
    expect(sub.body.entitlement.state).toBe("expired");
    expect(sub.body.trialLocked).toBe(true);
  });
});

describe("A1 compare API", () => {
  it("lists the packages with no Free plan; Practice unpriced, Managed from, E-invoicing yearly", async () => {
    const { planPrice } = await import("../../shared/plans");
    const r = await h.anon.get("/api/billing/plans");
    expect(r.status).toBe(200);
    expect(r.body.plans.map((p: { id: string }) => p.id)).toEqual([
      "starter",
      "professional",
      "enterprise",
      "practice",
      "managed",
      "einvoice",
    ]);
    const byId = Object.fromEntries(r.body.plans.map((p: { id: string }) => [p.id, p]));
    for (const id of ["starter", "professional", "enterprise"] as const) {
      expect(byId[id].pricing).toMatchObject({
        monthly: planPrice(id, "monthly"),
        yearly: planPrice(id, "yearly"),
      });
    }
    expect(byId.practice.pricing).toBeNull();
    expect(byId.managed.pricing).toMatchObject({ monthly: 499, yearly: null });
    expect(byId.einvoice.pricing).toMatchObject({ monthly: null, yearly: 990 });
    expect(JSON.stringify(r.body)).not.toMatch(/"free"|2,?000/i);
    for (const p of r.body.plans) expect(p.features.einvoicing, p.id).toBe(true);
  });
});
