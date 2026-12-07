/**
 * W5-B (R19-03, R19-09, R19-14): pure parts of the e-commerce adapters and the
 * OAuth contract of the accounting / POS connector skeletons (mocked HTTP).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SYNC_PAGES as SHOPIFY_MAX_PAGES,
  normaliseShopDomain,
  syncShopify,
} from "../../server/services/ecommerce/shopify";
import {
  MAX_SYNC_PAGES,
  minorToMajor,
  syncStripePayouts,
} from "../../server/services/ecommerce/stripe-payouts";
import { setEcommerceHttpClient } from "../../server/services/ecommerce/http";
import {
  ConnectorNotConfiguredError,
  buildAuthorizeUrl,
  connectorStatuses,
  exchangeAuthorizationCode,
  refreshAccessToken,
} from "../../server/services/connectors/oauth";

const draftHook = vi.hoisted(() => ({
  create: async (): Promise<{ id: string }> => ({ id: "x" }),
}));
vi.mock("../../server/services/connectors/draft-documents", () => ({
  createDraftInvoice: () => draftHook.create(),
}));

afterEach(() => setEcommerceHttpClient(null));

const XERO_ENV = {
  XERO_CLIENT_ID: "cid",
  XERO_CLIENT_SECRET: "csecret",
  XERO_REDIRECT_URI: "https://app.example.com/oauth/xero",
};

describe("W5-B e-commerce adapters", () => {
  it("[R19-03] shop domains are normalised to *.myshopify.com and anything else is refused", () => {
    expect(normaliseShopDomain("oud-house")).toBe("oud-house.myshopify.com");
    expect(normaliseShopDomain("https://Oud-House.myshopify.com/admin")).toBe(
      "oud-house.myshopify.com"
    );
    expect(normaliseShopDomain("evil.example.com")).toBeNull();
    expect(normaliseShopDomain("169.254.169.254")).toBeNull();
  });

  it("[R19-14] Stripe minor units convert exactly (zero-decimal currencies untouched)", () => {
    expect(minorToMajor(10500, "aed")).toBe("105.00");
    expect(minorToMajor(-336, "AED")).toBe("-3.36");
    expect(minorToMajor(1, "aed")).toBe("0.01");
    expect(minorToMajor(500, "JPY")).toBe("500");
    expect(minorToMajor(1050, "USD")).toBe("10.50");
  });

  it("[T-568] three-decimal currencies divide by 1000 and round to the 2dp column", () => {
    expect(minorToMajor(10000, "KWD")).toBe("10.00");
    expect(minorToMajor(10500, "bhd")).toBe("10.50");
    expect(minorToMajor(1235, "OMR")).toBe("1.24");
    expect(minorToMajor(-1235, "JOD")).toBe("-1.24");
    expect(minorToMajor(4, "TND")).toBe("0.00");
    expect(minorToMajor(-4, "TND")).toBe("0.00");
    expect(minorToMajor(-3360, "KWD")).toBe("-3.36");
  });

  it("[T-606] UGX is two-decimal in Stripe's API (amount 500 is UGX 5), not zero-decimal", () => {
    expect(minorToMajor(500, "UGX")).toBe("5.00");
    expect(minorToMajor(-123456, "ugx")).toBe("-1234.56");
    expect(minorToMajor(500, "JPY")).toBe("500");
  });

  it("[T-568] sync follows has_more past 20 pages and throws at the safety cap", async () => {
    const key = ["rk", "test", "x".repeat(12)].join("_");
    const ctxFor = (): Parameters<typeof syncStripePayouts>[0] =>
      ({
        companyId: "c1",
        credentials: { apiKey: key, accessToken: null },
        integration: { lastSyncAt: null },
        heartbeat: async () => undefined,
        recordTransaction: async () => null,
      }) as never;
    let calls = 0;
    setEcommerceHttpClient(async () => {
      calls++;
      return {
        status: 200,
        headers: {},
        body: {
          data: [
            {
              id: `txn_${calls}`,
              amount: 1,
              fee: 0,
              net: 1,
              currency: "usd",
              type: "charge",
              created: 1,
            },
          ],
          has_more: calls < 30,
        },
      };
    });
    const counts = await syncStripePayouts(ctxFor());
    expect(calls).toBe(30);
    expect(counts.skipped).toBe(30);

    calls = 0;
    setEcommerceHttpClient(async () => {
      calls++;
      return {
        status: 200,
        headers: {},
        body: {
          data: [
            {
              id: `txn_${calls}`,
              amount: 1,
              fee: 0,
              net: 1,
              currency: "usd",
              type: "charge",
              created: 1,
            },
          ],
          has_more: true,
        },
      };
    });
    await expect(syncStripePayouts(ctxFor())).rejects.toThrow(/more than/);
    expect(calls).toBe(MAX_SYNC_PAGES);
  });
});

describe("W5-B accounting / POS connectors (OAuth skeletons)", () => {
  it("[R19-09] every connector reports requires_external until its app is registered — never live", () => {
    const statuses = connectorStatuses({});
    expect(statuses.map((s) => s.id).sort()).toEqual([
      "foodics",
      "quickbooks",
      "salla",
      "xero",
      "zoho_books",
    ]);
    expect(statuses.every((s) => s.status === "requires_external")).toBe(true);
    expect(connectorStatuses(XERO_ENV).find((s) => s.id === "xero")!.status).toBe("sandbox");
    expect(() => buildAuthorizeUrl("xero", {})).toThrow(ConnectorNotConfiguredError);
  });

  it("[R19-14] authorize URL and code / refresh exchange follow the OAuth 2.0 contract", async () => {
    const { url, state } = buildAuthorizeUrl("xero", XERO_ENV);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://login.xero.com/identity/connect/authorize");
    expect(u.searchParams.get("client_id")).toBe("cid");
    expect(u.searchParams.get("redirect_uri")).toBe(XERO_ENV.XERO_REDIRECT_URI);
    expect(u.searchParams.get("state")).toBe(state);
    expect(u.searchParams.get("scope")).toContain("offline_access");

    const seen: Array<{ url: string; body: string; auth: string }> = [];
    setEcommerceHttpClient(async (reqUrl, init) => {
      seen.push({ url: reqUrl, body: init.body ?? "", auth: init.headers.Authorization });
      return {
        status: 200,
        headers: {},
        body: { access_token: "at", refresh_token: "rt", expires_in: 1800 },
      };
    });
    const tokens = await exchangeAuthorizationCode("xero", "code123", XERO_ENV);
    expect(tokens).toMatchObject({ accessToken: "at", refreshToken: "rt" });
    expect(seen[0].url).toBe("https://identity.xero.com/connect/token");
    expect(new URLSearchParams(seen[0].body).get("grant_type")).toBe("authorization_code");
    expect(new URLSearchParams(seen[0].body).get("code")).toBe("code123");
    expect(seen[0].auth).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    await refreshAccessToken("xero", "rt", XERO_ENV);
    expect(new URLSearchParams(seen[1].body).get("grant_type")).toBe("refresh_token");

    setEcommerceHttpClient(async () => ({
      status: 400,
      headers: {},
      body: { error: "invalid_grant" },
    }));
    await expect(exchangeAuthorizationCode("xero", "bad", XERO_ENV)).rejects.toThrow(/HTTP 400/);
  });
});

describe("T-569 Shopify order and invoice are created together", () => {
  const order = {
    id: 1,
    name: "#1",
    created_at: "2026-01-02T10:00:00Z",
    currency: "AED",
    total_price: "10.00",
    line_items: [{ id: 1, title: "Oud", quantity: 1, price: "10.00" }],
  };
  function makeCtx(failFirst: boolean) {
    const rows = new Map<string, string | null>();
    let fail = failFirst;
    const created: string[] = [];
    const ctx = {
      companyId: "c1",
      actorUserId: null,
      integration: { shopDomain: "x.myshopify.com", lastSyncAt: null },
      credentials: { accessToken: "t", apiKey: null },
      heartbeat: async () => undefined,
      recordTransaction: async (i: { externalId: string }) => {
        if (rows.has(i.externalId)) return null;
        rows.set(i.externalId, null);
        return "id";
      },
      linkDocument: async (e: string, inv: string) => void rows.set(e, inv),
      linkBankTransaction: async () => undefined,
      documentFor: async (e: string) =>
        rows.get(e) ? { id: rows.get(e)!, status: "draft" } : null,
      pendingRefunds: async () => [],
    };
    return { ctx, rows, created, shouldFail: () => fail, heal: () => void (fail = false) };
  }

  it("re-sync creates the invoice when the first attempt failed after the order row was stored", async () => {
    const h = makeCtx(true);
    draftHook.create = async () => {
      if (h.shouldFail()) throw new Error("db down");
      h.created.push("inv");
      return { id: "inv-1" };
    };
    setEcommerceHttpClient(async () => ({ status: 200, headers: {}, body: { orders: [order] } }));
    await expect(syncShopify(h.ctx as never)).rejects.toThrow("db down");
    expect(h.rows.get("order:1")).toBeNull();
    h.heal();
    const counts = await syncShopify(h.ctx as never);
    expect(h.rows.get("order:1")).toBe("inv-1");
    expect(counts.documents).toBe(1);
    const again = await syncShopify(h.ctx as never);
    expect(again.documents).toBe(0);
    expect(h.created).toHaveLength(1);
  });

  it("stops with an error instead of silently truncating past MAX_SYNC_PAGES", async () => {
    let calls = 0;
    setEcommerceHttpClient(async () => {
      calls++;
      return {
        status: 200,
        headers: { link: '<https://x/orders.json?page_info=abc>; rel="next"' },
        body: { orders: [] },
      };
    });
    const h = makeCtx(false);
    await expect(syncShopify(h.ctx as never)).rejects.toThrow(/more than/);
    expect(calls).toBe(SHOPIFY_MAX_PAGES);
  });
});
