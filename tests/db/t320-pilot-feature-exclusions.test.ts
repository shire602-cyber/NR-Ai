/**
 * T-320: DISABLED_FEATURES keeps pilot-excluded features out of reach through the API (every
 * method, reads too) while core bookkeeping keeps working; unset, nothing changes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
let t: Tenant;
const ALL = "aiAssistant,payroll,customerPortal,einvoiceTransmission,documentIntake";
const prev = process.env.DISABLED_FEATURES;

const base = () => `/api/companies/${t.company.id}`;

beforeAll(async () => {
  t = await h.createTenant();
});
afterAll(() => {
  if (prev === undefined) delete process.env.DISABLED_FEATURES;
  else process.env.DISABLED_FEATURES = prev;
});

function expectDisabled(res: { status: number; body: any }, feature: string) {
  expect(res.status).toBe(404);
  expect(res.body.code).toBe("FEATURE_DISABLED");
  expect(res.body.feature).toBe(feature);
}

describe("T-320 DISABLED_FEATURES unset", () => {
  it("never answers FEATURE_DISABLED and /auth/me lists nothing", async () => {
    delete process.env.DISABLED_FEATURES;
    const me = await t.as.get("/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.disabledFeatures).toEqual([]);
    for (const url of [`${base()}/employees`, `${base()}/payroll-runs`, "/api/ai/status"]) {
      const r = await t.as.get(url);
      expect(r.body?.code).not.toBe("FEATURE_DISABLED");
    }
  });
});

describe("T-320 DISABLED_FEATURES set", () => {
  beforeAll(() => {
    process.env.DISABLED_FEATURES = ALL;
  });

  it("lists the ids on /auth/me", async () => {
    const me = await t.as.get("/api/auth/me");
    expect(me.body.disabledFeatures).toEqual(ALL.split(","));
  });

  it("refuses AI and OCR for GET and POST", async () => {
    expectDisabled(await t.as.get("/api/ai/status"), "aiAssistant");
    expectDisabled(await t.as.post("/api/ai/chat", { message: "hi" }), "aiAssistant");
    expectDisabled(await t.as.get("/api/ocr/status"), "aiAssistant");
    expectDisabled(await t.as.post("/api/ocr/process", {}), "aiAssistant");
    expectDisabled(await t.as.get(`${base()}/ai-gl/queue`), "aiAssistant");
    expectDisabled(await t.as.post(`${base()}/anomalies/scan`, {}), "aiAssistant");
  });

  it("refuses payroll for GET and POST", async () => {
    expectDisabled(await t.as.get(`${base()}/employees`), "payroll");
    expectDisabled(await t.as.post(`${base()}/employees`, {}), "payroll");
    expectDisabled(await t.as.get(`${base()}/payroll-runs`), "payroll");
    expectDisabled(await t.as.post(`${base()}/payroll-runs`, {}), "payroll");
  });

  it("refuses the customer portal, staff and portal-user side", async () => {
    expectDisabled(await t.as.get(`${base()}/portal-access/summary`), "customerPortal");
    expectDisabled(await t.as.post("/api/portal/generate-access", {}), "customerPortal");
    expectDisabled(await t.anon.post("/api/portal/login/request", {}), "customerPortal");
    expectDisabled(await t.anon.get("/api/portal/sometoken/overview"), "customerPortal");
    expectDisabled(await t.as.get("/api/client-portal/dashboard"), "customerPortal");
  });

  it("refuses e-invoice transmission but keeps local drafting", async () => {
    const fake = "00000000-0000-4000-8000-000000000000";
    expectDisabled(
      await t.as.post(`/api/invoices/${fake}/einvoice/submit`, {}),
      "einvoiceTransmission"
    );
    expectDisabled(
      await t.as.post(`/api/invoices/${fake}/einvoice/resubmit`, {}),
      "einvoiceTransmission"
    );
    expectDisabled(await t.as.get(`${base()}/einvoicing/inbound`), "einvoiceTransmission");
    expectDisabled(
      await t.as.post(`${base()}/einvoicing/inbound/poll`, {}),
      "einvoiceTransmission"
    );
    expectDisabled(
      await t.anon.post(`/api/webhooks/einvoice/${t.company.id}/inbound`, {}),
      "einvoiceTransmission"
    );
    // local drafting is untouched (the invoice does not exist: the route answers, not the gate)
    const v = await t.as.get(`/api/invoices/${fake}/einvoice/validate`);
    expect(v.body?.code).not.toBe("FEATURE_DISABLED");
    const xml = await t.as.get(`/api/invoices/${fake}/einvoice-xml`);
    expect(xml.body?.code).not.toBe("FEATURE_DISABLED");
    const s = await t.as.get(`${base()}/einvoicing/settings`);
    expect(s.body?.code).not.toBe("FEATURE_DISABLED");
  });

  it("refuses document and email intake", async () => {
    expectDisabled(await t.as.get("/api/firm/email-intake/status"), "documentIntake");
    expectDisabled(await t.as.post("/api/firm/email-intake/poll", {}), "documentIntake");
    expectDisabled(await t.anon.post("/api/webhooks/email-intake", {}), "documentIntake");
    expectDisabled(await t.as.get(`${base()}/document-requirements`), "documentIntake");
    expectDisabled(await t.as.get(`${base()}/document-chases/queue`), "documentIntake");
  });

  it("keeps core bookkeeping working", async () => {
    for (const url of [
      `${base()}/invoices`,
      `${base()}/bills`,
      `${base()}/accounts`,
      `${base()}/bank-statements/unreconciled`,
      `${base()}/bank-accounts`,
      `${base()}/reports/profit-loss`,
      `${base()}/financial-statements/balance-sheet`,
    ]) {
      const r = await t.as.get(url);
      expect(r.body?.code, url).not.toBe("FEATURE_DISABLED");
      expect(r.status, url).toBeLessThan(500);
    }
    expect((await t.as.get(`${base()}/invoices`)).status).toBe(200);
    expect((await t.as.get(`${base()}/bills`)).status).toBe(200);
  });

  it("accepts a plan-feature id (fixedAssets) for every method", async () => {
    process.env.DISABLED_FEATURES = "fixedAssets";
    expectDisabled(await t.as.get(`${base()}/fixed-assets`), "fixedAssets");
    expect((await t.as.get(`${base()}/invoices`)).status).toBe(200);
    process.env.DISABLED_FEATURES = ALL;
  });
});
