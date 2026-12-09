/**
 * W5-B e-commerce adapters (R19-03, R19-08, R19-14) through an injectable HTTP
 * client fed with recorded, API-shaped fixtures (tests/fixtures/ecommerce/).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const fixture = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "ecommerce", name), "utf8"));

type Handler = (
  url: string,
  init: { headers: Record<string, string> }
) => {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

async function mockPlatform(handler: Handler | "offline") {
  const { setEcommerceHttpClient } = await import("../../server/services/ecommerce");
  const { PlatformUnreachableError } = await import("../../server/services/ecommerce/http");
  const calls: string[] = [];
  setEcommerceHttpClient(async (url, init) => {
    calls.push(url);
    if (handler === "offline") throw new PlatformUnreachableError("getaddrinfo ENOTFOUND");
    const r = handler(url, init);
    return { status: r.status, body: r.body, headers: r.headers ?? {} };
  });
  return calls;
}

const shopify: Handler = (url, init) => {
  if (init.headers["X-Shopify-Access-Token"] !== "shpat_valid")
    return { status: 401, body: { errors: "[API] Invalid API key or access token" } };
  if (url.endsWith("/shop.json"))
    return {
      status: 200,
      body: { shop: { name: "Oud House", myshopify_domain: "oud-house.myshopify.com" } },
    };
  if (url.includes("/orders.json")) return { status: 200, body: fixture("shopify-orders.json") };
  return { status: 404, body: {} };
};

async function connectShopify(t: Tenant, token: string) {
  return t.as.post(`/api/integrations/ecommerce/connect`, {
    companyId: t.company.id,
    platform: "shopify",
    shopDomain: "oud-house",
    accessToken: token,
  });
}

afterEach(async () => {
  const { setEcommerceHttpClient } = await import("../../server/services/ecommerce");
  setEcommerceHttpClient(null);
});

describe("W5-B Shopify adapter", () => {
  it("[R19-03] connecting with a junk token is refused (Shopify answers 401) and nothing is stored", async () => {
    await mockPlatform(shopify);
    const t = await h.createTenant();
    const r = await connectShopify(t, "fake");
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_CREDENTIALS");
    const rows = await h.sql(
      `SELECT count(*)::int AS n FROM ecommerce_integrations WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows[0].n).toBe(0);
  });

  it("[R19-03] a valid token connects; sync imports orders as draft invoices exactly once and refunds as draft credit notes", async () => {
    const calls = await mockPlatform(shopify);
    const t = await h.createTenant();
    const c = await connectShopify(t, "shpat_valid");
    expect(c.status, c.text).toBe(201);
    expect(c.body).toMatchObject({
      connectionStatus: "connected",
      externalAccountName: "Oud House",
      hasAccessToken: true,
    });
    expect(JSON.stringify(c.body)).not.toContain("shpat_valid");
    const stored = await h.sql(`SELECT access_token FROM ecommerce_integrations WHERE id = $1`, [
      c.body.id,
    ]);
    expect(stored[0].access_token).toMatch(/^enc:v1:/);
    expect(calls[0]).toBe("https://oud-house.myshopify.com/admin/api/2024-07/shop.json");

    const s1 = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s1.status, s1.text).toBe(200);
    expect(s1.body).toMatchObject({ status: "success", documents: 2, pending: 1 });
    const invs = await h.sql(
      `SELECT customer_name, status, total::text AS total, invoice_type FROM invoices WHERE company_id = $1 ORDER BY invoices.total DESC`,
      [t.company.id]
    );
    expect(invs).toEqual([
      { customer_name: "Layla Haddad", status: "draft", total: "210.00", invoice_type: "invoice" },
      {
        customer_name: "Shopify customer (#1002)",
        status: "draft",
        total: "52.50",
        invoice_type: "invoice",
      },
    ]);

    // Idempotent: a second sync imports nothing new.
    const s2 = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s2.body).toMatchObject({ imported: 0, documents: 0 });
    expect(
      (
        await h.sql(`SELECT count(*)::int AS n FROM invoices WHERE company_id = $1`, [t.company.id])
      )[0].n
    ).toBe(2);

    // Once the order invoice is issued, the waiting refund becomes a draft credit note.
    const [inv] = await h.sql(`SELECT id FROM invoices WHERE company_id = $1 AND total = 210`, [
      t.company.id,
    ]);
    const issue = await t.as.patch(`/api/invoices/${inv.id}/status`, { status: "sent" });
    expect(issue.status, issue.text).toBe(200);
    const s3 = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s3.status, s3.text).toBe(200);
    const cn = await h.sql(
      `SELECT status, total::text AS total, original_invoice_id FROM invoices WHERE company_id = $1 AND invoice_type = 'credit_note'`,
      [t.company.id]
    );
    expect(cn).toHaveLength(1);
    expect(cn[0]).toMatchObject({ status: "draft", original_invoice_id: inv.id });
    expect(Math.abs(Number(cn[0].total))).toBe(105);
  });

  it("[R19-03] with no outbound access connect fails with 503 and nothing reports connected", async () => {
    await mockPlatform("offline");
    const t = await h.createTenant();
    const r = await connectShopify(t, "shpat_valid");
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("PLATFORM_UNREACHABLE");
    expect(
      (
        await h.sql(`SELECT count(*)::int AS n FROM ecommerce_integrations WHERE company_id = $1`, [
          t.company.id,
        ])
      )[0].n
    ).toBe(0);
  });

  it("[R19-03] sync on an unconfigured (not connected) integration is 503 — never 'success'", async () => {
    const t = await h.createTenant();
    const [row] = await h.sql(
      `INSERT INTO ecommerce_integrations (company_id, platform, is_active, access_token, sync_status)
       VALUES ($1, 'shopify', true, 'fake', 'never') RETURNING id, connection_status`,
      [t.company.id]
    );
    expect(row.connection_status).toBe("not_connected");
    const r = await t.as.post(`/api/integrations/ecommerce/${row.id}/sync`);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("INTEGRATION_NOT_CONNECTED");
    await new Promise((res) => setTimeout(res, 2500)); // the old fake timer flipped to success after 2s
    const after = await h.sql(`SELECT sync_status FROM ecommerce_integrations WHERE id = $1`, [
      row.id,
    ]);
    expect(after[0].sync_status).toBe("never");
  });

  it("[R19-08] connecting and syncing need settings.company: a viewer or employee is refused", async () => {
    await mockPlatform(shopify);
    const viewer = await h.createTenant({ role: "employee" });
    const r = await connectShopify(viewer, "shpat_valid");
    expect(r.status).toBe(403);
    const owner = await h.createTenant();
    const c = await connectShopify(owner, "shpat_valid");
    const other = await h.createSecondTenant();
    const s = await other.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect([403, 404]).toContain(s.status);
  });
});

describe("[T-650] stale sync claim", () => {
  async function setup(ageMinutes: number) {
    await mockPlatform(shopify);
    const t = await h.createTenant();
    const c = await connectShopify(t, "shpat_valid");
    expect(c.status, c.text).toBe(201);
    await h.sql(
      `UPDATE ecommerce_integrations SET sync_status = 'syncing', updated_at = now() - make_interval(mins => $2) WHERE id = $1`,
      [c.body.id, ageMinutes]
    );
    return { t, id: c.body.id as string };
  }

  it("a 'syncing' row older than 15 minutes is taken over by the next sync", async () => {
    const { t, id } = await setup(30);
    const s = await t.as.post(`/api/integrations/ecommerce/${id}/sync`);
    expect(s.status, s.text).toBe(200);
    const rows = await h.sql(`SELECT sync_status FROM ecommerce_integrations WHERE id = $1`, [id]);
    expect(rows[0].sync_status).toBe("success");
  });

  it("a fresh 'syncing' row still returns 409", async () => {
    const { t, id } = await setup(1);
    const s = await t.as.post(`/api/integrations/ecommerce/${id}/sync`);
    expect(s.status).toBe(409);
    expect(s.body.code).toBe("SYNC_IN_PROGRESS");
  });
});

describe("W5-B Stripe payouts adapter", () => {
  it("[R19-14] verifies the key, imports charges/fees/payouts once as bank-style lines", async () => {
    await mockPlatform((url, init) => {
      if (init.headers.Authorization !== "Bearer rk_test_validkey123")
        return { status: 401, body: { error: { type: "invalid_request_error" } } };
      if (url.endsWith("/balance"))
        return { status: 200, body: { object: "balance", livemode: false } };
      if (url.includes("/balance_transactions"))
        return { status: 200, body: fixture("stripe-balance-transactions.json") };
      return { status: 404, body: {} };
    });
    const t = await h.createTenant();
    const bad = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_wrongkey999",
    });
    expect(bad.status).toBe(400);
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_validkey123",
    });
    expect(c.status, c.text).toBe(201);
    expect(c.body.externalAccountName).toBe("Stripe (test mode)");
    const s = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s.status, s.text).toBe(200);
    const lines = await h.sql(
      `SELECT external_id, amount::text AS amount, import_source FROM bank_transactions WHERE company_id = $1 ORDER BY external_id`,
      [t.company.id]
    );
    expect(lines).toEqual([
      { external_id: "txn_1Charge", amount: "105.00", import_source: "stripe" },
      { external_id: "txn_1Charge:fee", amount: "-3.36", import_source: "stripe" },
      { external_id: "txn_1Payout", amount: "-101.64", import_source: "stripe" },
    ]);
    const again = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(again.body.imported).toBe(0);
    expect(
      (
        await h.sql(`SELECT count(*)::int AS n FROM bank_transactions WHERE company_id = $1`, [
          t.company.id,
        ])
      )[0].n
    ).toBe(3);
  });

  it("[T-568] hitting the page cap fails the run and leaves lastSyncAt unchanged", async () => {
    const key = ["rk", "test", "z".repeat(12)].join("_");
    await mockPlatform((url) => {
      if (url.endsWith("/balance"))
        return { status: 200, body: { object: "balance", livemode: false } };
      if (url.includes("/balance_transactions"))
        return {
          status: 200,
          body: {
            data: [
              {
                id: "txn_cap",
                amount: 10000,
                fee: 0,
                net: 10000,
                currency: "kwd",
                type: "charge",
                created: 1700000000,
              },
            ],
            has_more: true,
          },
        };
      return { status: 404, body: {} };
    });
    const t = await h.createTenant();
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: key,
    });
    expect(c.status, c.text).toBe(201);
    const s = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s.status).toBe(502);
    const [row] = await h.sql(
      `SELECT sync_status, last_sync_at FROM ecommerce_integrations WHERE id = $1`,
      [c.body.id]
    );
    expect(row.sync_status).toBe("failed");
    expect(row.last_sync_at).toBeNull();
    const lines = await h.sql(
      `SELECT amount::text AS amount FROM bank_transactions WHERE company_id = $1 AND external_id = 'txn_cap'`,
      [t.company.id]
    );
    expect(lines).toEqual([{ amount: "10.00" }]);
  });

  const stripeFixture: Handler = (url) => {
    if (url.endsWith("/balance"))
      return { status: 200, body: { object: "balance", livemode: false } };
    if (url.includes("/balance_transactions"))
      return { status: 200, body: fixture("stripe-balance-transactions.json") };
    return { status: 404, body: {} };
  };

  it("[T-655] sync never adopts a user-created account named Stripe and keys on the integration", async () => {
    await mockPlatform(stripeFixture);
    const t = await h.createTenant();
    const [user] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, is_active, opening_balance)
       VALUES ($1, 'My Stripe', 'Stripe', 'AED', true, 0) RETURNING id`,
      [t.company.id]
    );
    const c1 = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_aaaaaaaa1111",
    });
    expect(c1.status, c1.text).toBe(201);
    expect((await t.as.post(`/api/integrations/ecommerce/${c1.body.id}/sync`)).status).toBe(200);
    const accounts = await h.sql(
      `SELECT id, account_number, provider_account_key FROM bank_accounts WHERE company_id = $1 ORDER BY created_at`,
      [t.company.id]
    );
    const created = accounts.filter((a: { id: string }) => a.id !== user.id);
    expect(created.length).toBeGreaterThan(0);
    for (const a of created) {
      expect(a.provider_account_key).toBe(`stripe:${c1.body.id}:test`);
      expect(a.account_number).toBeNull();
    }
    const onUser = await h.sql(
      `SELECT count(*)::int AS n FROM bank_transactions WHERE bank_statement_account_id = $1`,
      [user.id]
    );
    expect(onUser[0].n).toBe(0);
    // A second sync reuses the integration's own account (no duplicates).
    await t.as.post(`/api/integrations/ecommerce/${c1.body.id}/sync`);
    const after = await h.sql(
      `SELECT count(*)::int AS n FROM bank_accounts WHERE company_id = $1`,
      [t.company.id]
    );
    expect(after[0].n).toBe(accounts.length);
  });

  /** 500 pages then a cap; later runs answer from `later`. */
  function cappedStripe(later: Handler) {
    let page = 0;
    const urls: string[] = [];
    let phase: "first" | "later" = "first";
    const handler: Handler = (url, init) => {
      if (url.endsWith("/balance"))
        return { status: 200, body: { object: "balance", livemode: false } };
      if (!url.includes("/balance_transactions")) return { status: 404, body: {} };
      urls.push(url);
      if (phase === "later") return later(url, init);
      page++;
      return {
        status: 200,
        body: {
          data: [
            {
              id: `txn_p${page}`,
              amount: 100,
              fee: 0,
              net: 100,
              currency: "aed",
              type: "charge",
              created: 1700000000,
            },
          ],
          has_more: true,
        },
      };
    };
    return { handler, urls, startLater: () => ((phase = "later"), (urls.length = 0)) };
  }

  const stripeTx = (id: string) => ({
    id,
    amount: 100,
    fee: 0,
    net: 100,
    currency: "aed",
    type: "charge",
    created: 1700000000,
  });

  it("[T-605] a capped sync saves the cursor; the resume reads the tail and then the head, importing a transaction that arrived in between", async () => {
    const s = cappedStripe((url) => {
      if (url.includes("starting_after=txn_p500"))
        return { status: 200, body: { data: [stripeTx("txn_tail")], has_more: false } };
      // Head pass: no starting_after.
      return { status: 200, body: { data: [stripeTx("txn_new_at_head")], has_more: false } };
    });
    await mockPlatform(s.handler);
    const t = await h.createTenant();
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_cccccccc3333",
    });
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(502);
    const [row] = await h.sql(`SELECT settings FROM ecommerce_integrations WHERE id = $1`, [
      c.body.id,
    ]);
    const saved = JSON.parse(row.settings).stripeSyncCursor;
    expect(saved.after).toBe("txn_p500");
    expect(typeof saved.startedAt).toBe("number");
    s.startLater();
    const s2 = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s2.status, s2.text).toBe(200);
    expect(s.urls[0]).toContain("starting_after=txn_p500");
    expect(s.urls[1]).toContain("created[gte]=");
    expect(s.urls[1]).not.toContain("starting_after");
    const got = await h.sql(
      `SELECT external_id FROM ecommerce_transactions WHERE integration_id = $1 AND external_id IN ('txn_tail','txn_new_at_head') ORDER BY external_id`,
      [c.body.id]
    );
    expect(got.map((r: { external_id: string }) => r.external_id)).toEqual([
      "txn_new_at_head",
      "txn_tail",
    ]);
    const [done] = await h.sql(
      `SELECT settings, last_sync_at FROM ecommerce_integrations WHERE id = $1`,
      [c.body.id]
    );
    expect(done.settings).toBeNull();
    expect(done.last_sync_at).not.toBeNull();
  });

  it("[T-747] a finished multi-run head pass sets lastSyncAt to its watermark, not the run start", async () => {
    await mockPlatform((url) =>
      url.endsWith("/balance")
        ? { status: 200, body: { object: "balance", livemode: false } }
        : { status: 200, body: { data: [stripeTx("txn_wm")], has_more: false } }
    );
    const t = await h.createTenant();
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_wmwmwmwm1234",
    });
    expect(c.status, c.text).toBe(201);
    const watermark = Date.parse("2026-01-01T00:00:00Z");
    const started = watermark - 2 * 86400000;
    await h.sql(`UPDATE ecommerce_integrations SET settings = $2 WHERE id = $1`, [
      c.body.id,
      JSON.stringify({
        stripeHeadCursor: {
          after: "txn_prev",
          gteUnix: Math.floor(started / 1000) - 3600,
          startedAt: started,
          watermark,
        },
      }),
    ]);
    const s = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s.status, s.text).toBe(200);
    const [row] = await h.sql(
      `SELECT settings, (extract(epoch from last_sync_at) * 1000)::bigint AS ms FROM ecommerce_integrations WHERE id = $1`,
      [c.body.id]
    );
    expect(row.settings).toBeNull();
    expect(Number(row.ms)).toBe(watermark);
  });

  it("[T-747] a key change while a sync is running is not overwritten by that sync", async () => {
    const { setEcommerceHttpClient } = await import("../../server/services/ecommerce");
    const t = await h.createTenant();
    let reconnected = true; // the first connect must not trigger the mid-sync reconnect
    setEcommerceHttpClient(async (url: string) => {
      if (url.endsWith("/balance"))
        return { status: 200, headers: {}, body: { object: "balance", livemode: false } };
      if (!reconnected) {
        reconnected = true;
        const r = await t.as.post(`/api/integrations/ecommerce/connect`, {
          companyId: t.company.id,
          platform: "stripe_payouts",
          apiKey: "rk_test_midmidmid222",
        });
        expect(r.status, r.text).toBe(201);
      }
      return { status: 200, headers: {}, body: { data: [stripeTx("txn_mid")], has_more: false } };
    });
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_midmidmid111",
    });
    expect(c.status, c.text).toBe(201);
    reconnected = false;
    const s = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(s.status, s.text).toBe(200);
    const [row] = await h.sql(
      `SELECT last_sync_at, sync_status FROM ecommerce_integrations WHERE id = $1`,
      [c.body.id]
    );
    expect(row.last_sync_at).toBeNull();
    expect(row.sync_status).toBe("never");
  });

  it("[T-783] a vault re-encrypt while a sync is running still ends the sync as success, not syncing", async () => {
    const { setEcommerceHttpClient } = await import("../../server/services/ecommerce");
    const { encryptSecret, decryptSecret } = await import("../../server/services/secret-vault");
    const t = await h.createTenant();
    let id = "";
    let reencrypt = false;
    setEcommerceHttpClient(async (url: string) => {
      if (url.endsWith("/balance"))
        return { status: 200, headers: {}, body: { object: "balance", livemode: false } };
      if (reencrypt) {
        reencrypt = false;
        const [r] = await h.sql(`SELECT api_key FROM ecommerce_integrations WHERE id = $1`, [id]);
        const fresh = encryptSecret(decryptSecret(r.api_key));
        expect(fresh).not.toBe(r.api_key);
        await h.sql(`UPDATE ecommerce_integrations SET api_key = $2 WHERE id = $1`, [id, fresh]);
      }
      return { status: 200, headers: {}, body: { data: [stripeTx("txn_re")], has_more: false } };
    });
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_reenc111111",
    });
    expect(c.status, c.text).toBe(201);
    id = c.body.id;
    reencrypt = true;
    const s = await t.as.post(`/api/integrations/ecommerce/${id}/sync`);
    expect(s.status, s.text).toBe(200);
    const [row] = await h.sql(
      `SELECT last_sync_at, sync_status FROM ecommerce_integrations WHERE id = $1`,
      [id]
    );
    expect(row.sync_status).toBe("success");
    expect(row.last_sync_at).not.toBeNull();
  });

  it("[T-605] reconnecting with another key clears the saved cursor (and keeps other settings)", async () => {
    const s = cappedStripe(() => ({
      status: 200,
      body: { data: [stripeTx("txn_other")], has_more: false },
    }));
    await mockPlatform(s.handler);
    const t = await h.createTenant();
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_eeeeeeee5555",
    });
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(502);
    await h.sql(
      `UPDATE ecommerce_integrations SET settings = (settings::jsonb || '{"keep":1}'::jsonb)::text WHERE id = $1`,
      [c.body.id]
    );
    await h.sql(`UPDATE ecommerce_integrations SET last_sync_at = now() WHERE id = $1`, [
      c.body.id,
    ]);
    // T-747: the same key re-entered keeps its watermark.
    const same = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_eeeeeeee5555",
    });
    expect(same.status, same.text).toBe(201);
    const [kept] = await h.sql(`SELECT last_sync_at FROM ecommerce_integrations WHERE id = $1`, [
      c.body.id,
    ]);
    expect(kept.last_sync_at).not.toBeNull();
    const again = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_ffffffff6666",
    });
    expect(again.status, again.text).toBe(201);
    const [row] = await h.sql(
      `SELECT settings, last_sync_at FROM ecommerce_integrations WHERE id = $1`,
      [c.body.id]
    );
    // The key change also records that older mode-only bank accounts are not adopted (T-784).
    expect(JSON.parse(row.settings)).toEqual({ keep: 1, stripeNoModeKeyAdoption: true });
    // T-747: a different key may be another account: the watermark restarts.
    expect(row.last_sync_at).toBeNull();
  });

  it("[T-655] a legacy 'Stripe' account is adopted only when it holds this integration's lines", async () => {
    await mockPlatform(stripeFixture);
    const { pool } = await import("../../server/db");
    const { stripeBankAccount } = await import("../../server/services/ecommerce/stripe-payouts");
    const t = await h.createTenant();
    const c = await t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey: "rk_test_gggggggg7777",
    });
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(200);
    const [acct] = await h.sql(
      `SELECT ba.id FROM bank_accounts ba WHERE ba.company_id = $1 AND ba.provider_account_key = $2 AND ba.currency = 'AED'`,
      [t.company.id, `stripe:${c.body.id}:test`]
    );
    // Make it look like a pre-T-655 account: unkeyed, holding this integration's lines.
    await h.sql(`UPDATE bank_accounts SET provider_account_key = NULL WHERE id = $1`, [acct.id]);
    const adopted = await stripeBankAccount(pool, t.company.id, c.body.id, "AED", "Stripe", false);
    expect(adopted).toBe(acct.id);
    const [stamped] = await h.sql(`SELECT provider_account_key FROM bank_accounts WHERE id = $1`, [
      acct.id,
    ]);
    expect(stamped.provider_account_key).toBe(`stripe:${c.body.id}:test`);

    // No-adopt: an unkeyed 'Stripe' account whose lines are not this integration's.
    const other = await h.createTenant();
    const [legacy] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, is_active, opening_balance)
       VALUES ($1, 'Old Stripe', 'Stripe', 'AED', true, 0) RETURNING id`,
      [other.company.id]
    );
    await h.sql(
      `INSERT INTO bank_transactions (company_id, bank_statement_account_id, transaction_date, description, amount, reference, import_source, external_id, is_reconciled, match_status)
       VALUES ($1, $2, now(), 'x', 1, 'txn_foreign', 'stripe', 'txn_foreign', false, 'unmatched')`,
      [other.company.id, legacy.id]
    );
    const fresh = await stripeBankAccount(
      pool,
      other.company.id,
      "00000000-0000-4000-8000-000000000001",
      "AED",
      "Stripe",
      false
    );
    expect(fresh).not.toBe(legacy.id);
    const [still] = await h.sql(`SELECT provider_account_key FROM bank_accounts WHERE id = $1`, [
      legacy.id,
    ]);
    expect(still.provider_account_key).toBeNull();
  });

  it("[T-743] test and live keys get separate accounts; the legacy mode-less key is adopted once", async () => {
    await mockPlatform(stripeFixture);
    const { pool } = await import("../../server/db");
    const { stripeBankAccount } = await import("../../server/services/ecommerce/stripe-payouts");
    const t = await h.createTenant();
    const integ = "00000000-0000-4000-8000-0000000000aa";
    const [legacy] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
       VALUES ($1, 'Stripe balance (AED)', 'Stripe', $2, 'AED', true, 0) RETURNING id`,
      [t.company.id, `stripe:${integ}`]
    );
    const test = await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", false);
    expect(test).toBe(legacy.id);
    const [rewritten] = await h.sql(
      `SELECT provider_account_key, account_number FROM bank_accounts WHERE id = $1`,
      [legacy.id]
    );
    expect(rewritten.provider_account_key).toBe(`stripe:${integ}:test`);
    expect(rewritten.account_number).toBeNull();
    // Same mode again: same account. Live on the same integration: its own account.
    expect(await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", false)).toBe(
      legacy.id
    );
    const live = await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", true);
    expect(live).not.toBe(legacy.id);
    const [liveRow] = await h.sql(
      `SELECT provider_account_key, account_number FROM bank_accounts WHERE id = $1`,
      [live]
    );
    expect(liveRow.provider_account_key).toBe(`stripe:${integ}:live`);
    expect(liveRow.account_number).toBeNull();
    // Clearing or editing account_number (the user-editable field) changes nothing.
    await h.sql(`UPDATE bank_accounts SET account_number = 'my number' WHERE id = $1`, [live]);
    expect(await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", true)).toBe(live);
    // Another currency is another account; another company never sees this key.
    expect(await stripeBankAccount(pool, t.company.id, integ, "USD", "Stripe", false)).not.toBe(
      legacy.id
    );
    const other = await h.createTenant();
    expect(await stripeBankAccount(pool, other.company.id, integ, "AED", "Stripe", false)).not.toBe(
      legacy.id
    );
  });

  it("[T-784] reconnecting to a different Stripe account starts a new bank account; the same account reuses it", async () => {
    await mockPlatform(stripeFixture);
    const { pool } = await import("../../server/db");
    const { stripeBankAccount } = await import("../../server/services/ecommerce/stripe-payouts");
    const t = await h.createTenant();
    const integ = "00000000-0000-4000-8000-0000000000cc";
    // An account written by the earlier (mode-only) version.
    const [old] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
       VALUES ($1, 'Stripe balance (AED)', 'Stripe', $2, 'AED', true, 0) RETURNING id`,
      [t.company.id, `stripe:${integ}:test`]
    );
    // First sync with a known account adopts the mode-only account and stamps the account id.
    const a1 = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_AAA"
    );
    expect(a1).toBe(old.id);
    const [stamped] = await h.sql(`SELECT provider_account_key FROM bank_accounts WHERE id = $1`, [
      old.id,
    ]);
    expect(stamped.provider_account_key).toBe(`stripe:${integ}:test:acct_AAA`);
    // Same Stripe account again: same bank account.
    expect(
      await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", false, "acct_AAA")
    ).toBe(old.id);
    // Reconnected to a different Stripe account: a separate bank account.
    const b = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_BBB"
    );
    expect(b).not.toBe(old.id);
    expect(
      await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", false, "acct_BBB")
    ).toBe(b);
    // Back to the first account: its original bank account again.
    expect(
      await stripeBankAccount(pool, t.company.id, integ, "AED", "Stripe", false, "acct_AAA")
    ).toBe(old.id);
  });

  /** Stripe mock whose /account answer and balance-transaction ids are switchable per test. */
  function stripeAccountMock(state: { acct: string | number; suffix: string }) {
    return mockPlatform((url, init) => {
      if (url.endsWith("/account")) {
        return typeof state.acct === "number"
          ? { status: state.acct, body: {} }
          : { status: 200, body: { id: state.acct } };
      }
      if (url.includes("/balance_transactions")) {
        const base = fixture("stripe-balance-transactions.json") as {
          data: { id: string }[];
        };
        return {
          status: 200,
          body: {
            ...base,
            data: base.data.map((d) => ({ ...d, id: `${d.id}${state.suffix}` })),
          },
        };
      }
      return stripeFixture(url, init);
    });
  }

  const stripeKeys = async (t: Tenant) =>
    (
      await h.sql(
        `SELECT DISTINCT provider_account_key AS k FROM bank_accounts WHERE company_id = $1 AND bank_name = 'Stripe' ORDER BY 1`,
        [t.company.id]
      )
    ).map((r: { k: string }) => r.k);

  const connectStripe = (t: Tenant, apiKey: string) =>
    t.as.post(`/api/integrations/ecommerce/connect`, {
      companyId: t.company.id,
      platform: "stripe_payouts",
      apiKey,
    });

  it("[T-784] a reconnect to another Stripe account syncs onto a separate bank account", async () => {
    const state = { acct: "acct_1First", suffix: "" };
    await stripeAccountMock(state);
    const t = await h.createTenant();
    const c = await connectStripe(t, "rk_test_hhhhhhhh8888");
    expect(c.status, c.text).toBe(201);
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(200);
    expect(await stripeKeys(t)).toEqual([`stripe:${c.body.id}:test:acct_1First`]);
    // Same integration, new key on another Stripe account, different balance transactions.
    state.acct = "acct_2Second";
    state.suffix = "_b";
    expect((await connectStripe(t, "rk_test_iiiiiiii9999")).status).toBe(201);
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(200);
    expect(await stripeKeys(t)).toEqual([
      `stripe:${c.body.id}:test:acct_1First`,
      `stripe:${c.body.id}:test:acct_2Second`,
    ]);
    const lines = await h.sql(
      `SELECT ba.provider_account_key AS k, bt.external_id AS ext
         FROM bank_transactions bt JOIN bank_accounts ba ON ba.id = bt.bank_statement_account_id
        WHERE bt.company_id = $1 AND bt.import_source = 'stripe'`,
      [t.company.id]
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines as { k: string; ext: string }[]) {
      expect(l.k.endsWith(l.ext.includes("_b") ? "acct_2Second" : "acct_1First")).toBe(true);
    }
    expect(lines.some((l: { ext: string }) => l.ext.includes("_b"))).toBe(true);
  });

  it("[T-784] a transient /account failure reuses the stored account id and makes no second bank account", async () => {
    const state: { acct: string | number; suffix: string } = { acct: "acct_1First", suffix: "" };
    await stripeAccountMock(state);
    const t = await h.createTenant();
    const c = await connectStripe(t, "rk_test_jjjjjjjj1010");
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(200);
    state.acct = 500;
    state.suffix = "_later";
    await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(await stripeKeys(t)).toEqual([`stripe:${c.body.id}:test:acct_1First`]);
    const [n] = await h.sql(
      `SELECT count(*)::int AS n FROM bank_transactions WHERE company_id = $1 AND external_id LIKE '%_later'`,
      [t.company.id]
    );
    expect(n.n).toBeGreaterThan(0); // the failed /account did not stop the import, and it landed on the keyed account
  });

  it("[T-784] a transient /account failure with no stored id fails the sync instead of using the mode-only key", async () => {
    const state: { acct: string | number; suffix: string } = { acct: 503, suffix: "" };
    await stripeAccountMock(state);
    const t = await h.createTenant();
    const c = await connectStripe(t, "rk_test_kkkkkkkk1111");
    const failed = await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(failed.status).not.toBe(200);
    expect(await stripeKeys(t)).toEqual([]);
  });

  it("[T-784] an unreadable key A does not let a reconnect to readable B adopt A's account; a first upgrade of the same key does", async () => {
    const state: { acct: string | number; suffix: string } = { acct: 403, suffix: "" };
    await stripeAccountMock(state);
    const t = await h.createTenant();
    const c = await connectStripe(t, "rk_test_llllllll1212");
    expect((await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`)).status).toBe(200);
    const modeKey = `stripe:${c.body.id}:test`;
    expect(await stripeKeys(t)).toEqual([modeKey]);
    const [modeRow] = await h.sql(`SELECT id FROM bank_accounts WHERE provider_account_key = $1`, [
      modeKey,
    ]);
    // Normal upgrade: the same key becomes readable, so the mode-only account is adopted.
    state.acct = "acct_Same";
    state.suffix = "_up";
    await t.as.post(`/api/integrations/ecommerce/${c.body.id}/sync`);
    expect(await stripeKeys(t)).toEqual([`${modeKey}:acct_Same`]);
    const [adopted] = await h.sql(`SELECT id FROM bank_accounts WHERE provider_account_key = $1`, [
      `${modeKey}:acct_Same`,
    ]);
    expect(adopted.id).toBe(modeRow.id);

    // A second integration state: unreadable A, then a reconnect to readable B.
    const t2 = await h.createTenant();
    state.acct = 403;
    state.suffix = "";
    const c2 = await connectStripe(t2, "rk_test_mmmmmmmm1313");
    expect((await t2.as.post(`/api/integrations/ecommerce/${c2.body.id}/sync`)).status).toBe(200);
    const mode2 = `stripe:${c2.body.id}:test`;
    expect(await stripeKeys(t2)).toEqual([mode2]);
    state.acct = "acct_B";
    state.suffix = "_b";
    expect((await connectStripe(t2, "rk_test_nnnnnnnn1414")).status).toBe(201);
    expect((await t2.as.post(`/api/integrations/ecommerce/${c2.body.id}/sync`)).status).toBe(200);
    expect(await stripeKeys(t2)).toEqual([mode2, `${mode2}:acct_B`]);
  });

  it("[T-784] a legacy stripe:<integ> row is not re-keyed to a new account after a keyed row exists", async () => {
    await mockPlatform(stripeFixture);
    const { pool } = await import("../../server/db");
    const { stripeBankAccount } = await import("../../server/services/ecommerce/stripe-payouts");
    const t = await h.createTenant();
    const integ = "00000000-0000-4000-8000-0000000000ee";
    const keyed = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_AAA"
    );
    const [legacy] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
       VALUES ($1, 'Stripe balance (AED)', 'Stripe', $2, 'AED', true, 0) RETURNING id`,
      [t.company.id, `stripe:${integ}`]
    );
    const b = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_BBB"
    );
    expect(b).not.toBe(legacy.id);
    expect(b).not.toBe(keyed);
    const [still] = await h.sql(`SELECT provider_account_key FROM bank_accounts WHERE id = $1`, [
      legacy.id,
    ]);
    expect(still.provider_account_key).toBe(`stripe:${integ}`);
    // Not adopted either when the integration was reconnected (adoption disallowed).
    const t2 = await h.createTenant();
    const [legacy2] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
       VALUES ($1, 'Stripe balance (AED)', 'Stripe', $2, 'AED', true, 0) RETURNING id`,
      [t2.company.id, `stripe:${integ}`]
    );
    const c = await stripeBankAccount(
      pool,
      t2.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_CCC",
      false
    );
    expect(c).not.toBe(legacy2.id);
  });

  it("[T-784] a stray mode-only row is not adopted once an account-keyed row exists", async () => {
    await mockPlatform(stripeFixture);
    const { pool } = await import("../../server/db");
    const { stripeBankAccount } = await import("../../server/services/ecommerce/stripe-payouts");
    const t = await h.createTenant();
    const integ = "00000000-0000-4000-8000-0000000000dd";
    const keyed = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_AAA"
    );
    const [stray] = await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, provider_account_key, currency, is_active, opening_balance)
       VALUES ($1, 'Stripe balance (AED)', 'Stripe', $2, 'AED', true, 0) RETURNING id`,
      [t.company.id, `stripe:${integ}:test`]
    );
    const other = await stripeBankAccount(
      pool,
      t.company.id,
      integ,
      "AED",
      "Stripe",
      false,
      "acct_CCC"
    );
    expect(other).not.toBe(stray.id);
    expect(other).not.toBe(keyed);
    const [still] = await h.sql(`SELECT provider_account_key FROM bank_accounts WHERE id = $1`, [
      stray.id,
    ]);
    expect(still.provider_account_key).toBe(`stripe:${integ}:test`);
  });

  it("[T-743] migration 0177 moves exact stripe:<uuid> numbers to provider_account_key, once, and is re-runnable", async () => {
    const t = await h.createTenant();
    const integ = "00000000-0000-4000-8000-0000000000bb";
    const ins = async (name: string, number: string | null, created: string, bank = "Stripe") =>
      (
        await h.sql(
          `INSERT INTO bank_accounts (company_id, name_en, bank_name, account_number, currency, is_active, opening_balance, created_at)
           VALUES ($1, $2, $5, $3, 'AED', true, 0, $4) RETURNING id`,
          [t.company.id, name, number, created, bank]
        )
      )[0].id as string;
    // A user account that pasted the same number, older than the Stripe-named one.
    const userCopy = await ins("user pasted", `stripe:${integ}`, "2025-12-01", "Emirates NBD");
    const oldest = await ins("oldest", `stripe:${integ}`, "2026-01-01");
    const dupe = await ins("hand-copied duplicate", `stripe:${integ}`, "2026-02-01");
    const typed = await ins("user typed", "stripe:my-own-number", "2026-01-01");
    const plain = await ins("plain", "123456", "2026-01-01");
    // The migration is part of the harness schema; run its backfill again as the re-run check.
    const sqlText = fs.readFileSync(
      path.join(__dirname, "..", "..", "migrations", "0177_bank_accounts_provider_key.sql"),
      "utf8"
    );
    await h.sql(`UPDATE bank_accounts SET provider_account_key = NULL WHERE company_id = $1`, [
      t.company.id,
    ]);
    await h.sql(sqlText);
    const read = async () =>
      h.sql(
        `SELECT id, account_number, provider_account_key FROM bank_accounts WHERE company_id = $1`,
        [t.company.id]
      );
    const byId = (rows: { id: string }[], id: string) => rows.find((r) => r.id === id) as any;
    const first = await read();
    expect(byId(first, oldest)).toMatchObject({
      account_number: null,
      provider_account_key: `stripe:${integ}`,
    });
    // The Stripe-named account wins over an older user account with the same number.
    expect(byId(first, userCopy)).toMatchObject({
      account_number: `stripe:${integ}`,
      provider_account_key: null,
    });
    // Duplicates, typed numbers and plain numbers are untouched.
    expect(byId(first, dupe)).toMatchObject({
      account_number: `stripe:${integ}`,
      provider_account_key: null,
    });
    expect(byId(first, typed)).toMatchObject({
      account_number: "stripe:my-own-number",
      provider_account_key: null,
    });
    expect(byId(first, plain)).toMatchObject({
      account_number: "123456",
      provider_account_key: null,
    });
    await h.sql(sqlText);
    expect(await read()).toEqual(first);
  });
});
