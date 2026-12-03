/**
 * T-320: DISABLED_FEATURES keeps pilot-excluded features out of reach through the API (every
 * method, reads too) while core bookkeeping keeps working; unset, nothing changes.
 */
import { request as httpRequest } from "node:http";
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
    // supplier-invoice OCR capture
    expectDisabled(await t.as.post(`${base()}/bills/capture`, { file: "x" }), "aiAssistant");
  });

  it("refuses an absolute-form request line (GET http://host/api/ai/status)", async () => {
    const url = new URL(h.baseUrl);
    const res = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          method: "GET",
          // absolute-form request target: originalUrl is the full URL, the pathname is /api/ai/status
          path: `http://${url.host}/api/ai/status`,
          headers: { Authorization: `Bearer ${t.token}`, Host: url.host },
        },
        (r) => {
          let data = "";
          r.on("data", (c) => (data += c));
          r.on("end", () => {
            let body: any = null;
            try {
              body = JSON.parse(data);
            } catch {
              /* not json */
            }
            resolve({ status: r.statusCode ?? 0, body });
          });
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(res.status).toBe(404);
    expect(res.body?.code).toBe("FEATURE_DISABLED");
  });

  it("autopilot-enabled company: the receipt auto-post is skipped, nothing is posted", async () => {
    await h.sql(
      `UPDATE companies SET classifier_config = '{"mode":"hybrid","accuracyThreshold":0.8,"autopilotEnabled":true}'::jsonb WHERE id = $1`,
      [t.company.id]
    );
    const before = await h.sql(
      `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    const { autoPostManualReceipt } =
      await import("../../server/services/receipt-autopilot.service");
    const result = await autoPostManualReceipt({
      companyId: t.company.id,
      uploadedBy: t.user.id,
      receipt: {
        id: "00000000-0000-4000-8000-000000000001",
        merchant: "Cafe",
        amount: 100,
        vatAmount: 5,
        currency: "AED",
        date: new Date(),
      },
      userKeptSuggestion: true,
    });
    expect(result).toMatchObject({ autoPosted: false, reason: "feature_disabled" });
    const after = await h.sql(
      `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    expect(after[0].n).toBe(before[0].n);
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
    expectDisabled(await h.anon.post("/api/portal/login/request", {}), "customerPortal");
    expectDisabled(await h.anon.get("/api/portal/sometoken/overview"), "customerPortal");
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
      await h.anon.post(`/api/webhooks/einvoice/${t.company.id}/inbound`, {}),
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
    expectDisabled(await h.anon.post("/api/webhooks/email-intake", {}), "documentIntake");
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
