/**
 * A1: the monthly accounting-invoice allowance, enforced where invoices are written
 * (server/services/billing/invoice-quota.ts), not just on one route.
 *
 *   - Free (the trial is over, no paid plan): the 20th invoice of the Dubai month is created, the
 *     21st is a 402 INVOICE_LIMIT_REACHED;
 *   - a retry of the 20th with the same Idempotency-Key returns the same invoice and uses no slot;
 *   - two concurrent creates at 19 give exactly one success;
 *   - credit/debit notes, imports and last month's invoices do not count;
 *   - the trial, Starter (200) and firm-billed client books follow their own allowance;
 *   - cash sales (another write path) hit the same boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const draft = (customerName = "Allowance Customer") => ({
  customerName,
  date: dubaiToday(),
  lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
});

/** A company whose trial ended long ago and has no paid plan: the Free package. */
async function freeTenant(): Promise<Tenant> {
  const t = await h.createTenant();
  await h.sql(
    `UPDATE subscriptions SET created_at = now() - interval '90 days',
            trial_ends_at = now() - interval '76 days' WHERE company_id = $1`,
    [t.company.id]
  );
  return t;
}

/** Insert `n` invoice rows created now (cheap way to reach 19 without 19 API calls). */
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

describe("A1 Free invoice allowance (20 a month)", () => {
  it("the 20th invoice is created and the 21st is refused with a localisable 402", async () => {
    const t = await freeTenant();
    await seed(t, 19);
    const twentieth = await t.as.post(`${base(t)}/invoices`, draft("The 20th"));
    expect(twentieth.status, twentieth.text).toBe(200);
    expect((await usage(t)).used).toBe(20);

    const twentyFirst = await t.as.post(`${base(t)}/invoices`, draft("The 21st"));
    expect(twentyFirst.status, twentyFirst.text).toBe(402);
    expect(twentyFirst.body).toMatchObject({
      code: "INVOICE_LIMIT_REACHED",
      details: { resource: "invoices", used: 20, limit: 20, currentTier: "free" },
    });
    expect(twentyFirst.body.message).toMatch(/20 invoices/);
    // Nothing was created and no number was burnt by the refusal.
    expect((await usage(t)).used).toBe(20);
    const rows = await h.sql(
      `SELECT 1 FROM invoices WHERE company_id = $1 AND customer_name = $2`,
      [t.company.id, "The 21st"]
    );
    expect(rows).toHaveLength(0);
  });

  it("a retry of the 20th with the same Idempotency-Key returns it and consumes no second slot", async () => {
    const t = await freeTenant();
    await seed(t, 19);
    const key = "retry-key-twentieth-0001";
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
    expect((await usage(t)).used).toBe(20);

    // A genuinely new request (another key, or none) is the 21st.
    const other = await t.as.post(`${base(t)}/invoices`, draft("Another"), {
      headers: { "Idempotency-Key": "a-different-key-0002" },
    });
    expect(other.status).toBe(402);
    const bare = await t.as.post(`${base(t)}/invoices`, draft("No key"));
    expect(bare.status).toBe(402);
  });

  it("two concurrent creates at 19 give exactly one 200 and one 402", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await freeTenant();
    await seed(t, 19);
    const [a, b] = await Promise.all([
      t.as.post(`${base(t)}/invoices`, draft("Race A"), {
        headers: { "Idempotency-Key": "race-key-a-000001" },
      }),
      t.as.post(`${base(t)}/invoices`, draft("Race B"), {
        headers: { "Idempotency-Key": "race-key-b-000002" },
      }),
    ]);
    expect([a.status, b.status].sort(), `${a.text} ${b.text}`).toEqual([200, 402]);
    expect((await usage(t)).used).toBe(20);
  });

  it("credit notes, debit notes and imports do not count; last month's invoices do not count", async () => {
    const t = await freeTenant();
    await seed(t, 10, { type: "credit_note", prefix: "CN" });
    await seed(t, 5, { type: "debit_note", prefix: "DN" });
    await seed(t, 40, { source: "import", prefix: "IMP" });
    await seed(t, 30, {
      createdAt: new Date(Date.now() - 45 * 86_400_000).toISOString(),
      prefix: "OLD",
    });
    expect((await usage(t)).used).toBe(0);
    await seed(t, 19);
    const ok = await t.as.post(`${base(t)}/invoices`, draft());
    expect(ok.status, ok.text).toBe(200);
  });

  it("deleting a draft frees its slot", async () => {
    const t = await freeTenant();
    await seed(t, 19);
    const twentieth = await t.as.post(`${base(t)}/invoices`, draft("Draft to drop"));
    expect(twentieth.status, twentieth.text).toBe(200);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(402);
    const del = await t.as.delete(`/api/invoices/${twentieth.body.id}`);
    expect(del.status, del.text).toBe(200);
    expect((await t.as.post(`${base(t)}/invoices`, draft("Again"))).status).toBe(200);
  });

  it("a cash sale is another write path and hits the same allowance", async () => {
    const t = await freeTenant();
    await seed(t, 20);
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
  it("the trial is not capped at 20", async () => {
    const t = await h.createTenant();
    await seed(t, 25);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(200);
  });

  it("Starter allows 200 a month and refuses the 201st", async () => {
    const t = await h.createTenant({ planId: "starter" });
    await seed(t, 199);
    expect((await t.as.post(`${base(t)}/invoices`, draft("200th"))).status).toBe(200);
    const over = await t.as.post(`${base(t)}/invoices`, draft("201st"));
    expect(over.status, over.text).toBe(402);
    expect(over.body.details).toMatchObject({ limit: 200, currentTier: "starter" });
  });

  it("Professional and Practice are unlimited", async () => {
    for (const planId of ["professional", "practice"]) {
      const t = await h.createTenant({ planId });
      await seed(t, 250);
      expect((await t.as.post(`${base(t)}/invoices`, draft())).status, planId).toBe(200);
    }
  });

  it("with enforcement off nothing is refused (development and test default)", async () => {
    vi.stubEnv("BILLING_ENFORCEMENT", "false");
    const t = await freeTenant();
    await seed(t, 30);
    expect((await t.as.post(`${base(t)}/invoices`, draft())).status).toBe(200);
  });

  it("another tenant's invoices never count against this company", async () => {
    const a = await freeTenant();
    const b = await freeTenant();
    await seed(a, 20);
    expect((await b.as.post(`${base(b)}/invoices`, draft())).status).toBe(200);
  });
});

describe("A1 Free keeps e-invoicing and loses only paid modules", () => {
  it("a Free company can prepare e-invoice XML and open its validation", async () => {
    const t = await freeTenant();
    const inv = await t.as.post(`${base(t)}/invoices`, draft());
    expect(inv.status, inv.text).toBe(200);
    // Validation is a read; generate-einvoice is a write gated by the einvoicing feature (every plan).
    const validate = await t.as.get(`/api/invoices/${inv.body.id}/einvoice/validate`);
    expect(validate.status, validate.text).toBe(200);
    const gen = await t.as.post(`/api/invoices/${inv.body.id}/generate-einvoice`, {});
    expect(gen.status, gen.text).not.toBe(402);
    expect(gen.status, gen.text).not.toBe(403);
  });

  it("a Free company is refused a paid-only module with 403 TIER_LOCKED, never a lock-out", async () => {
    const t = await freeTenant();
    const refused = await t.as.post(`${base(t)}/employees`, { name: "Not on Free" });
    expect(refused.status, refused.text).toBe(403);
    expect(refused.body.code).toBe("TIER_LOCKED");
    const read = await t.as.get(`${base(t)}/invoices`);
    expect(read.status).toBe(200);
  });

  it("GET /api/billing/plans lists five packages with Practice unpriced", async () => {
    const r = await h.anon.get("/api/billing/plans");
    expect(r.status).toBe(200);
    expect(r.body.plans.map((p: { id: string }) => p.id)).toEqual([
      "free",
      "starter",
      "professional",
      "enterprise",
      "practice",
    ]);
    const byId = Object.fromEntries(r.body.plans.map((p: { id: string }) => [p.id, p]));
    expect(byId.free.pricing).toMatchObject({ monthly: 0, yearly: 0 });
    expect(byId.starter.pricing).toMatchObject({ monthly: 49, yearly: 468 });
    expect(byId.professional.pricing).toMatchObject({ monthly: 129, yearly: 1188 });
    expect(byId.enterprise.pricing).toMatchObject({ monthly: 299, yearly: 2988 });
    expect(byId.practice.pricing).toBeNull();
    for (const p of r.body.plans) expect(p.features.einvoicing, p.id).toBe(true);
  });
});
