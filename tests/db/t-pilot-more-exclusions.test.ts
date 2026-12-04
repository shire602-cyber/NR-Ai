/**
 * Pilot more exclusions: DISABLED_FEATURES ids smsMessaging, outboundWebhooks,
 * thirdPartyConnectors and socialLogin keep the remaining external processors out of reach.
 * Routes answer 404 FEATURE_DISABLED, the dunning SMS is never handed to Twilio, and no webhook
 * request leaves the process; with the ids unset the same paths behave normally.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
let t: Tenant;
const prev = {
  disabled: process.env.DISABLED_FEATURES,
  sid: process.env.TWILIO_ACCOUNT_SID,
  auth: process.env.TWILIO_AUTH_TOKEN,
  sender: process.env.SMS_SENDER_ID,
};
const base = () => `/api/companies/${t.company.id}`;
const DAY = 86_400_000;

// Fake provider values, assembled at runtime (nothing here is a real account value).
const fakeSid = () => ["fake", "sid", "1"].join("-");
const fakeToken = () => ["fake", "token", "1"].join("-");

function restore(key: keyof typeof prev, env: string) {
  if (prev[key] === undefined) delete process.env[env];
  else process.env[env] = prev[key];
}

beforeAll(async () => {
  t = await h.createTenant();
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  restore("disabled", "DISABLED_FEATURES");
  restore("sid", "TWILIO_ACCOUNT_SID");
  restore("auth", "TWILIO_AUTH_TOKEN");
  restore("sender", "SMS_SENDER_ID");
});

function expectDisabled(res: { status: number; body: any }, feature: string) {
  expect(res.status).toBe(404);
  expect(res.body.code).toBe("FEATURE_DISABLED");
  expect(res.body.feature).toBe(feature);
}

describe("routes with the ids set", () => {
  beforeAll(() => {
    process.env.DISABLED_FEATURES =
      "smsMessaging,outboundWebhooks,thirdPartyConnectors,socialLogin";
  });

  it("outboundWebhooks refuses endpoint management", async () => {
    expectDisabled(await t.as.get(`${base()}/webhooks`), "outboundWebhooks");
    expectDisabled(
      await t.as.post(`${base()}/webhooks`, { url: "https://93.184.215.14/x", events: ["*"] }),
      "outboundWebhooks"
    );
    expectDisabled(await t.as.get("/api/webhooks/events"), "outboundWebhooks");
  });

  it("thirdPartyConnectors refuses e-commerce connect/sync and Google Sheets", async () => {
    expectDisabled(
      await t.as.get(`/api/integrations/ecommerce?companyId=${t.company.id}`),
      "thirdPartyConnectors"
    );
    expectDisabled(
      await t.as.post("/api/integrations/ecommerce/connect", { companyId: t.company.id }),
      "thirdPartyConnectors"
    );
    expectDisabled(
      await t.as.post("/api/integrations/google-sheets/export/invoices", {}),
      "thirdPartyConnectors"
    );
  });

  it("socialLogin refuses OAuth routes but password login still answers", async () => {
    expectDisabled(await h.anon.get("/api/auth/oauth/providers"), "socialLogin");
    expectDisabled(await h.anon.get("/api/auth/oauth/google/start"), "socialLogin");
    const login = await h.anon.post("/api/auth/login", {
      email: "nobody@example.test",
      password: ["Not", "A", "Real", "Pass", 1].join("-"),
    });
    expect(login.body?.code).not.toBe("FEATURE_DISABLED");
    expect(login.status).toBeLessThan(500);
  });

  it("lists the ids on /auth/me", async () => {
    const me = await t.as.get("/api/auth/me");
    expect(me.body.disabledFeatures).toEqual([
      "smsMessaging",
      "outboundWebhooks",
      "thirdPartyConnectors",
      "socialLogin",
    ]);
  });
});

describe("routes with the ids unset", () => {
  beforeAll(() => {
    delete process.env.DISABLED_FEATURES;
  });

  it("answers normally", async () => {
    for (const url of [`${base()}/webhooks`, "/api/webhooks/events"]) {
      const r = await t.as.get(url);
      expect(r.body?.code, url).not.toBe("FEATURE_DISABLED");
    }
    const eco = await t.as.get(`/api/integrations/ecommerce?companyId=${t.company.id}`);
    expect(eco.body?.code).not.toBe("FEATURE_DISABLED");
    const providers = await h.anon.get("/api/auth/oauth/providers");
    expect(providers.status).toBe(200);
  });
});

describe("dunning SMS", () => {
  async function smsFixture() {
    const tt = await h.createTenant();
    const c = await tt.as.post(`/api/companies/${tt.company.id}/customer-contacts`, {
      name: "Sms Customer",
      email: "ap@customer.example",
      phone: "0501234567",
    });
    expect(c.status, c.text).toBeLessThan(300);
    const inv = await tt.as.post(`/api/companies/${tt.company.id}/invoices`, {
      contactId: c.body.id,
      date: dubaiIso(new Date(Date.now() - 35 * DAY)),
      lines: [{ description: "Retainer", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(inv.status, inv.text).toBe(200);
    const s = await tt.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    await h.sql(`UPDATE invoices SET due_date = now() - interval '5 days' WHERE id = $1`, [
      inv.body.id,
    ]);
    const r = await tt.as.post(`/api/companies/${tt.company.id}/reminder-settings`, {
      reminderType: "invoice_overdue",
      isEnabled: true,
      daysAfterDue: 1,
      sendEmail: false,
      sendInApp: false,
      sendSms: true,
    });
    expect(r.status, r.text).toBe(200);
    return { tt, settingId: r.body.id as string };
  }

  function spyTwilio() {
    const real = globalThis.fetch;
    const twilio: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("twilio.com")) {
        twilio.push(url);
        return new Response("{}", { status: 201 });
      }
      return real(input, init);
    });
    return twilio;
  }

  it("with smsMessaging disabled no SMS reaches Twilio and the level is logged skipped", async () => {
    process.env.TWILIO_ACCOUNT_SID = fakeSid();
    process.env.TWILIO_AUTH_TOKEN = fakeToken();
    process.env.SMS_SENDER_ID = "TEST";
    process.env.DISABLED_FEATURES = "smsMessaging";
    const { tt, settingId } = await smsFixture();
    const twilio = spyTwilio();
    const { runDunningScan } = await import("../../server/services/scheduler.service");
    await runDunningScan(new Date());
    expect(twilio).toEqual([]);
    const logs = await h.sql<{ channel: string; status: string; error: string | null }>(
      `SELECT channel, status, error_message AS error FROM reminder_logs WHERE reminder_setting_id = $1`,
      [settingId]
    );
    expect(logs).toEqual([{ channel: "sms", status: "skipped", error: "sms_messaging_disabled" }]);
    expect(tt.company.id).toBeTruthy();
  });

  it("with the id unset and the provider configured the SMS is sent", async () => {
    process.env.TWILIO_ACCOUNT_SID = fakeSid();
    process.env.TWILIO_AUTH_TOKEN = fakeToken();
    process.env.SMS_SENDER_ID = "TEST";
    delete process.env.DISABLED_FEATURES;
    const { settingId } = await smsFixture();
    const twilio = spyTwilio();
    const { runDunningScan } = await import("../../server/services/scheduler.service");
    await runDunningScan(new Date());
    expect(twilio.length).toBeGreaterThan(0);
    const logs = await h.sql<{ status: string }>(
      `SELECT status FROM reminder_logs WHERE reminder_setting_id = $1`,
      [settingId]
    );
    expect(logs).toEqual([{ status: "sent" }]);
  });
});

describe("outbound webhook delivery", () => {
  afterEach(async () => {
    const { setWebhookTransport } = await import("../../server/services/webhook.service");
    setWebhookTransport(null);
  });

  async function endpoint() {
    delete process.env.DISABLED_FEATURES;
    const tt = await h.createTenant();
    const r = await tt.as.post(`/api/companies/${tt.company.id}/webhooks`, {
      url: "https://93.184.215.14/pilot-receiver",
      events: ["bill.approved"],
    });
    expect(r.status, r.text).toBe(201);
    return { tt, endpointId: r.body.id as string };
  }

  it("with outboundWebhooks disabled nothing is queued and nothing is sent", async () => {
    const svc = await import("../../server/services/webhook.service");
    const { tt, endpointId } = await endpoint();
    let calls = 0;
    svc.setWebhookTransport(async () => {
      calls++;
      return { status: 200, ok: true, bodyText: "ok" };
    });
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    const ids = await svc.enqueueWebhookEvent(tt.company.id, "bill.approved", { x: 1 });
    expect(ids).toEqual([]);
    expect(calls).toBe(0);
    const rows = await h.sql(`SELECT id FROM webhook_deliveries WHERE webhook_endpoint_id = $1`, [
      endpointId,
    ]);
    expect(rows).toEqual([]);
  });

  it("a percent-encoded endpoint id cannot bypass the gate; inbound callbacks still answer", async () => {
    const { tt, endpointId } = await endpoint();
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    const encoded = endpointId.replace(/^./, (c) => `%${c.charCodeAt(0).toString(16)}`);
    expect(encoded).not.toBe(endpointId);
    expectDisabled(await tt.as.get(`/api/webhooks/${endpointId}`), "outboundWebhooks");
    expectDisabled(await tt.as.get(`/api/webhooks/${encoded}`), "outboundWebhooks");
    expectDisabled(await tt.as.post(`/api/webhooks/${encoded}/test`, {}), "outboundWebhooks");
    expectDisabled(
      await tt.as.post(`/api/webhooks/${encoded}/deliveries/${endpointId}/replay`, {}),
      "outboundWebhooks"
    );
    const rows = await h.sql(`SELECT id FROM webhook_deliveries WHERE webhook_endpoint_id = $1`, [
      endpointId,
    ]);
    expect(rows).toEqual([]);
    for (const url of [
      "/api/webhooks/stripe",
      `/api/webhooks/einvoice/${tt.company.id}/inbound`,
      "/api/webhooks/email-intake",
    ]) {
      const r = await h.anon.post(url, {});
      expect(r.body?.code, url).not.toBe("FEATURE_DISABLED");
    }
    const bad = await tt.as.get("/api/webhooks/%zz");
    expect(bad.status).toBe(400);
  });

  it("non-canonical uuid spellings cannot bypass the gate, and 404 in the handler when enabled", async () => {
    const { tt, endpointId } = await endpoint();
    const bare = endpointId.replace(/-/g, "");
    const braced = `{${endpointId}}`;
    const encodedBraced = encodeURIComponent(braced);
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    for (const id of [bare, encodedBraced, bare.toUpperCase()]) {
      expectDisabled(await tt.as.get(`/api/webhooks/${id}`), "outboundWebhooks");
      expectDisabled(await tt.as.post(`/api/webhooks/${id}/test`, {}), "outboundWebhooks");
      expectDisabled(
        await tt.as.post(`/api/webhooks/${id}/deliveries/${bare}/replay`, {}),
        "outboundWebhooks"
      );
    }
    const rows = await h.sql(`SELECT id FROM webhook_deliveries WHERE webhook_endpoint_id = $1`, [
      endpointId,
    ]);
    expect(rows).toEqual([]);
    delete process.env.DISABLED_FEATURES;
    const plain = await tt.as.get(`/api/webhooks/${bare}/deliveries`);
    // Refused before or in the handler (a central uuid param check answers 400, the handler 404).
    expect([400, 404]).toContain(plain.status);
    expect(plain.body?.code).not.toBe("FEATURE_DISABLED");
    const ok = await tt.as.get(`/api/webhooks/${endpointId}/deliveries`);
    expect(ok.status).toBe(200);
  });

  it("an already queued delivery is not sent by the retry worker while disabled", async () => {
    const svc = await import("../../server/services/webhook.service");
    const { tt, endpointId } = await endpoint();
    let calls = 0;
    svc.setWebhookTransport(async () => {
      calls++;
      return { status: 500, ok: false, bodyText: "boom" };
    });
    const [deliveryId] = await svc.enqueueWebhookEvent(tt.company.id, "bill.approved", { x: 1 });
    expect(deliveryId).toBeTruthy();
    expect(calls).toBe(1);
    await h.sql(`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = $1`, [
      deliveryId,
    ]);
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    expect(await svc.attemptWebhookDelivery(deliveryId, { force: true })).toBe("skipped");
    await svc.processDueWebhookDeliveries();
    expect(calls).toBe(1);
    // Re-enabled, the same worker sends it.
    delete process.env.DISABLED_FEATURES;
    await svc.processDueWebhookDeliveries();
    expect(calls).toBe(2);
    expect(endpointId).toBeTruthy();
  });
});
