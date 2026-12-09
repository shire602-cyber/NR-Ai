/**
 * W5-B (R19-03, R19-09, R19-14): pure parts of the e-commerce adapters and the
 * OAuth contract of the accounting / POS connector skeletons (mocked HTTP).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SYNC_PAGES as SHOPIFY_MAX_PAGES,
  normaliseShopDomain,
  syncShopify,
} from "../../server/services/ecommerce/shopify";
import {
  MAX_SYNC_PAGES,
  feeLineAmount,
  minorToMajor,
  syncStripePayouts,
  withoutStripeCursors,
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

const DEFAULT_SETTINGS = '{"stripeSyncCursor":{"after":"txn_5","startedAt":1700000000000},"x":1}';
const pqCalls = vi.hoisted(() => [] as { text: string; params: unknown[] }[]);
// The settings row is stateful: saved cursors are what the next sync reads.
const settingsStore = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../../server/services/connectors/pq", () => ({
  pq: async (text: string, params: unknown[] = []) => {
    pqCalls.push({ text, params });
    if (text.includes("FOR UPDATE")) {
      return { rows: [{ settings: settingsStore.value }], rowCount: 1 };
    }
    if (text.includes("UPDATE ecommerce_integrations SET settings")) {
      settingsStore.value = params[0] as string | null;
    }
    return { rows: [], rowCount: 0 };
  },
}));

beforeEach(() => {
  settingsStore.value = DEFAULT_SETTINGS;
});

afterEach(() => {
  setEcommerceHttpClient(null);
  pqCalls.length = 0;
});

/**
 * Mock Stripe: /balance answers livemode, /account answers 403 (a key that cannot read the
 * connected account, so the T-784 identity lookup is a no-op here), every other request goes
 * to `handler`, so cursor and page-cap assertions only see balance_transactions calls.
 */
function mockStripe(handler: (url: string) => unknown) {
  setEcommerceHttpClient((async (url: string) => {
    if (url.endsWith("/balance")) {
      return { status: 200, headers: {}, body: { object: "balance", livemode: false } };
    }
    if (url.endsWith("/account")) {
      return { status: 403, headers: {}, body: { error: { message: "no access" } } };
    }
    return handler(url);
  }) as never);
}

const savedSettings = () => JSON.parse(settingsStore.value ?? "{}") as Record<string, any>;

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
    // True zero-decimal currencies stay whole units.
    expect(minorToMajor(500, "JPY")).toBe("500");
  });

  it("[T-605] fee line is round(net) - round(amount) and skipped when it rounds to 0.00", () => {
    // KWD 10.005 charge, 0.0015 fee: net 10.0035. Rounded lines 10.01 (amount) and 10.00 (net).
    expect(feeLineAmount({ amount: 10005, net: 10003, currency: "KWD" })).toBe("-0.01");
    // amount 1.235 -> 1.24, net 1.230 -> 1.23: the lines tie to net.
    expect(feeLineAmount({ amount: 1235, net: 1230, currency: "OMR" })).toBe("-0.01");
    // A 0.4 fils fee vanishes at 2dp: no fee line.
    expect(feeLineAmount({ amount: 10000, net: 9996, currency: "KWD" })).toBeNull();
    expect(feeLineAmount({ amount: 1000, net: 970, currency: "AED" })).toBe("-0.30");
    expect(feeLineAmount({ amount: 1000, net: 1000, currency: "AED" })).toBeNull();
  });

  const resumeSettings = '{"stripeSyncCursor":{"after":"txn_5","startedAt":1700000000000},"x":1}';
  const resumeCtx = (): Parameters<typeof syncStripePayouts>[0] =>
    ({
      companyId: "c1",
      credentials: { apiKey: ["rk", "test", "x".repeat(12)].join("_"), accessToken: null },
      integration: { id: "i1", lastSyncAt: null, settings: resumeSettings },
      heartbeat: async () => undefined,
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      recordTransaction: async () => null,
    }) as never;
  const onePage = {
    status: 200,
    headers: {},
    body: {
      data: [
        { id: "txn_9", amount: 1, fee: 0, net: 1, currency: "usd", type: "charge", created: 1 },
      ],
      has_more: false,
    },
  };

  it("[T-605] a resumed sync reads the tail, then a head pass from the interrupted start, then clears the cursor", async () => {
    const urls: string[] = [];
    mockStripe((url: string) => {
      urls.push(url);
      return onePage;
    });
    await syncStripePayouts(resumeCtx());
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("starting_after=txn_5");
    // Head pass: created[gte] = start (1700000000s) minus 3600, no starting_after.
    expect(urls[1]).toContain("created[gte]=1699996400");
    expect(urls[1]).not.toContain("starting_after");
    const clear = pqCalls.filter((c) => c.text.includes("UPDATE ecommerce_integrations")).pop();
    expect(clear?.params[0]).toBe('{"x":1}');
  });

  it("[T-605] a 4xx on the saved cursor drops it and restarts from the head", async () => {
    const urls: string[] = [];
    mockStripe((url: string) => {
      urls.push(url);
      return url.includes("starting_after=txn_5")
        ? { status: 400, headers: {}, body: {} }
        : onePage;
    });
    await syncStripePayouts(resumeCtx());
    expect(urls[0]).toContain("starting_after=txn_5");
    expect(urls[1]).not.toContain("starting_after");
    expect(urls).toHaveLength(2);
    const clear = pqCalls.filter((c) => c.text.includes("UPDATE ecommerce_integrations")).pop();
    expect(clear?.params[0]).toBe('{"x":1}');
  });

  it("[T-568] sync follows has_more past 20 pages and throws at the safety cap", async () => {
    const key = ["rk", "test", "x".repeat(12)].join("_");
    const ctxFor = (): Parameters<typeof syncStripePayouts>[0] =>
      ({
        companyId: "c1",
        credentials: { apiKey: key, accessToken: null },
        integration: { id: "i1", lastSyncAt: null, settings: null },
        heartbeat: async () => undefined,
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
        recordTransaction: async () => null,
      }) as never;
    let calls = 0;
    mockStripe(() => {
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
    mockStripe(() => {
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

  describe("[T-747] resume cursors", () => {
    const ctxFrom = (settings: string | null): Parameters<typeof syncStripePayouts>[0] =>
      ({
        companyId: "c1",
        credentials: { apiKey: ["rk", "test", "x".repeat(12)].join("_"), accessToken: null },
        integration: { id: "i1", lastSyncAt: null, settings },
        heartbeat: async () => undefined,
        transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
        recordTransaction: async () => null,
      }) as never;
    const page = (id: string, hasMore: boolean) => ({
      status: 200,
      headers: {},
      body: {
        data: [{ id, amount: 1, fee: 0, net: 1, currency: "usd", type: "charge", created: 1 }],
        has_more: hasMore,
      },
    });
    const START = 1700000000000;
    const tailOnly = `{"stripeSyncCursor":{"after":"txn_5","startedAt":${START}},"x":1}`;

    it("a resumed run that hits the page cap again keeps the ORIGINAL startedAt in the tail cursor", async () => {
      let n = 0;
      mockStripe(() => page(`txn_t${++n}`, true));
      await expect(syncStripePayouts(ctxFrom(tailOnly))).rejects.toThrow(
        /progress was saved and the next sync continues/
      );
      expect(n).toBe(MAX_SYNC_PAGES);
      const saved = savedSettings();
      expect(saved.stripeSyncCursor).toEqual({
        after: `txn_t${MAX_SYNC_PAGES}`,
        startedAt: START,
      });
      expect(saved.stripeHeadCursor).toBeUndefined();
      expect(saved.x).toBe(1);
    });

    it("a failure mid-head keeps the original startedAt and the head cursor, with no tail cursor", async () => {
      let heads = 0;
      mockStripe((url: string) => {
        if (url.includes("starting_after=txn_5")) return page("txn_6", false);
        heads++;
        return heads === 1 ? page("txn_h1", true) : { status: 500, headers: {}, body: {} };
      });
      await expect(syncStripePayouts(ctxFrom(tailOnly))).rejects.toThrow();
      const saved = savedSettings();
      expect(saved.stripeSyncCursor).toBeUndefined();
      expect(saved.stripeHeadCursor).toMatchObject({
        after: "txn_h1",
        gteUnix: START / 1000 - 3600,
        startedAt: START,
      });
    });

    it("a capped head pass saves its own cursor and the next sync continues it, then completes", async () => {
      // Run 1: the tail finishes at once, the head pass never ends and hits the cap.
      let n = 0;
      mockStripe((url: string) =>
        url.includes("starting_after=txn_5") ? page("txn_6", false) : page(`txn_h${++n}`, true)
      );
      await expect(syncStripePayouts(ctxFrom(tailOnly))).rejects.toThrow(
        /progress was saved and the next sync continues/
      );
      const afterRun1 = savedSettings();
      expect(afterRun1.stripeHeadCursor.after).toBe(`txn_h${n}`);
      expect(afterRun1.stripeHeadCursor.startedAt).toBe(START);
      expect(afterRun1.stripeSyncCursor).toBeUndefined();
      const watermark = afterRun1.stripeHeadCursor.watermark as number;
      expect(watermark).toBeGreaterThan(START);

      // Run 2 reads only the head, from the saved position, and clears everything.
      const urls: string[] = [];
      mockStripe((url: string) => {
        urls.push(url);
        return page("txn_hlast", false);
      });
      const counts = await syncStripePayouts(ctxFrom(settingsStore.value));
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain(`starting_after=${afterRun1.stripeHeadCursor.after}`);
      expect(urls[0]).toContain(`created[gte]=${START / 1000 - 3600}`);
      expect(savedSettings()).toEqual({ x: 1 });
      // lastSyncAt may only advance to where the head pass began, not to this run's start.
      expect(counts.syncedThrough?.getTime()).toBe(watermark);
    });

    it("lastSyncAt is not advanced while a cursor remains (the run throws instead of returning)", async () => {
      mockStripe(() => page("txn_x", true));
      await expect(syncStripePayouts(ctxFrom(null))).rejects.toThrow(/more than/);
      expect(savedSettings().stripeSyncCursor.after).toBe("txn_x");
      // A clean fresh run returns no watermark override and leaves no cursor.
      settingsStore.value = null;
      mockStripe(() => page("txn_y", false));
      const counts = await syncStripePayouts(ctxFrom(null));
      expect(counts.syncedThrough).toBeUndefined();
      expect(settingsStore.value).toBeNull();
    });

    it("[T-747c] new credentials drop both cursors and keep unrelated settings", () => {
      const both = JSON.stringify({
        stripeSyncCursor: { after: "a", startedAt: 1 },
        stripeHeadCursor: { after: null, gteUnix: 1, startedAt: 1, watermark: 1 },
        keep: 1,
      });
      // T-784: new credentials also mark the integration so mode-only bank accounts of
      // the old key are never adopted; both cursors are gone and `keep` survives.
      expect(JSON.parse(withoutStripeCursors(both)!)).toEqual({
        keep: 1,
        stripeNoModeKeyAdoption: true,
      });
      expect(
        JSON.parse(withoutStripeCursors('{"stripeSyncCursor":{"after":"a","startedAt":1}}')!)
      ).toEqual({ stripeNoModeKeyAdoption: true });
    });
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
