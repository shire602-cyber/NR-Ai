/** T-320: DISABLED_FEATURES parsing, path matching, job gating and nav hiding. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listJobs, registerJob, resetJobs } from "../../server/platform/job-registry";
import {
  DISABLED_FEATURE_IDS,
  PILOT_NO_EFFECT_FEATURES,
  DisabledFeaturesError,
  disabledIdForRoute,
  parseDisabledFeatures,
} from "../../shared/pilot-exclusions";
import {
  disabledFeatureForPath,
  pilotFeatureExclusionPolicy,
} from "../../server/middleware/pilotFeatureExclusions";
import {
  PLAN_FEATURE_RULES,
  UUID_SEG,
  gateSegments,
  matchGateRule,
} from "../../server/middleware/featureGate";
import {
  JOB_FEATURES,
  disabledFeatureIds,
  jobDisabledByPilot,
} from "../../server/config/pilot-exclusions";
import { hideDisabledGroups } from "../../client/src/components/layout/useNavGroups";
import { CUSTOMER_GROUPS, NRA_GROUP } from "../../client/src/components/layout/nav-config";
import { PLAN_FEATURES } from "../../shared/plans";

describe("T-320 parseDisabledFeatures", () => {
  it("treats empty and blank as no exclusions", () => {
    expect(parseDisabledFeatures(undefined)).toEqual([]);
    expect(parseDisabledFeatures("")).toEqual([]);
    expect(parseDisabledFeatures("  , ,")).toEqual([]);
  });
  it("trims, dedupes and keeps order", () => {
    expect(parseDisabledFeatures(" payroll, aiAssistant ,payroll")).toEqual([
      "payroll",
      "aiAssistant",
    ]);
  });
  it("accepts the groups and plan-feature ids", () => {
    for (const id of [
      "smsMessaging",
      "outboundWebhooks",
      "thirdPartyConnectors",
      "socialLogin",
      "aiAssistant",
      "payroll",
      "customerPortal",
      "einvoiceTransmission",
      "documentIntake",
      "fixedAssets",
    ]) {
      expect(parseDisabledFeatures(id)).toEqual([id]);
    }
  });
  it("refuses unknown ids and the protected core", () => {
    expect(() => parseDisabledFeatures("payrol")).toThrow(DisabledFeaturesError);
    expect(() => parseDisabledFeatures("bookkeeping")).toThrow(DisabledFeaturesError);
    expect(() => parseDisabledFeatures("einvoiceCore,payroll")).toThrow(/einvoiceCore/);
  });
  it("offers every plan feature except the core and the no-effect ids", () => {
    for (const f of PLAN_FEATURES) {
      const refused =
        f === "bookkeeping" ||
        f === "einvoiceCore" ||
        (PILOT_NO_EFFECT_FEATURES as readonly string[]).includes(f);
      expect(DISABLED_FEATURE_IDS.includes(f)).toBe(!refused);
    }
    expect(() => parseDisabledFeatures("multiCurrency")).toThrow(DisabledFeaturesError);
  });
  it("pins the no-effect list to the plan gate table", () => {
    // Features with no non-conditional gate rule would be a silent no-op if accepted.
    const noRule = PLAN_FEATURES.filter(
      (f) => !PLAN_FEATURE_RULES.some((r) => r.feature === f && !r.when)
    );
    for (const f of noRule) expect(PILOT_NO_EFFECT_FEATURES).toContain(f);
    // multiCurrency has a rule (exchange rates) but those are core reads: refused on purpose.
    const extra = PILOT_NO_EFFECT_FEATURES.filter((f) => !noRule.includes(f));
    expect(extra).toEqual(["multiCurrency"]);
  });
});

describe("T-320 disabledFeatureForPath", () => {
  const all = [
    "aiAssistant",
    "payroll",
    "customerPortal",
    "einvoiceTransmission",
    "documentIntake",
  ];
  it("is null when nothing is disabled", () => {
    expect(disabledFeatureForPath("/api/ai/chat", [])).toBeNull();
  });
  it("matches regardless of case and query string", () => {
    expect(disabledFeatureForPath("/API/AI/Chat?x=1", all)).toBe("aiAssistant");
  });
  it("keeps core and local e-invoice drafting", () => {
    for (const p of [
      "/api/companies/c1/invoices",
      "/api/companies/c1/bank-accounts",
      "/api/invoices/i1/einvoice/validate",
      "/api/invoices/i1/einvoice-xml",
      "/api/invoices/i1/generate-einvoice",
      "/api/companies/c1/einvoicing/settings",
      "/api/ocr/export-excel",
      "/api/portal/einvoicing-approve/tok",
    ]) {
      expect(
        disabledFeatureForPath(
          p,
          all.filter((x) => x !== "einvoiceTransmission")
        )
      ).toBeNull();
    }
    expect(disabledFeatureForPath("/api/invoices/i1/einvoice/validate", all)).toBeNull();
  });
  it("sends the approver page to einvoiceTransmission, not the portal", () => {
    expect(disabledFeatureForPath("/api/portal/einvoicing-approve/tok", all)).toBe(
      "einvoiceTransmission"
    );
    expect(
      disabledFeatureForPath("/api/portal/einvoicing-approve/tok", ["customerPortal"])
    ).toBeNull();
  });
  it("covers bill capture OCR", () => {
    expect(disabledFeatureForPath("/api/companies/c1/bills/capture", ["aiAssistant"])).toBe(
      "aiAssistant"
    );
    expect(disabledFeatureForPath("/api/companies/c1/bills", ["aiAssistant"])).toBeNull();
  });
  it("takes the union of the group table and the plan gate table", () => {
    // companies/*/anomalies/scan is in the plan table (and the group table); ai-gl only in the group.
    expect(disabledFeatureForPath("/api/companies/c1/anomalies/scan", ["aiAssistant"])).toBe(
      "aiAssistant"
    );
    expect(disabledFeatureForPath("/api/companies/c1/payroll/sif/validate", ["payroll"])).toBe(
      "payroll"
    );
  });
  it("matches the pathname for an absolute-form request line", () => {
    const run = (req: Record<string, unknown>) => {
      const out: { status?: number; body?: any; next: boolean } = { next: false };
      const res = {
        status(s: number) {
          out.status = s;
          return res;
        },
        json(b: unknown) {
          out.body = b;
          return res;
        },
      };
      process.env.DISABLED_FEATURES = "aiAssistant";
      pilotFeatureExclusionPolicy(req as any, res as any, () => {
        out.next = true;
      });
      delete process.env.DISABLED_FEATURES;
      return out;
    };
    // Express mounted at /api: baseUrl "/api", path "/ai/status", originalUrl the full URL.
    const abs = run({
      method: "GET",
      baseUrl: "/api",
      path: "/ai/status",
      originalUrl: "http://example.test/api/ai/status",
    });
    expect(abs.status).toBe(404);
    expect(abs.body.code).toBe("FEATURE_DISABLED");
    const plain = run({
      method: "GET",
      baseUrl: "/api",
      path: "/ai/status",
      originalUrl: "/api/ai/status",
    });
    expect(plain.status).toBe(404);
    const open = run({
      method: "GET",
      baseUrl: "/api",
      path: "/companies/c1/invoices",
      originalUrl: "http://example.test/api/companies/c1/invoices",
    });
    expect(open.next).toBe(true);
  });
  it("uses the plan gate table for a plan-feature id, ignoring method", () => {
    expect(disabledFeatureForPath("/api/companies/c1/fixed-assets", ["fixedAssets"])).toBe(
      "fixedAssets"
    );
    expect(disabledFeatureForPath("/api/companies/c1/invoices", ["multiCurrency"])).toBeNull();
  });
});

describe("pilot more exclusions (sms, webhooks, connectors, social login)", () => {
  const only = (id: string, path: string) => disabledFeatureForPath(path, [id]);
  it("accepts the new ids as one recommended full pilot value", () => {
    const full =
      "aiAssistant,payroll,customerPortal,einvoiceTransmission,documentIntake,smsMessaging,outboundWebhooks,thirdPartyConnectors,socialLogin";
    expect(parseDisabledFeatures(full)).toHaveLength(9);
  });
  it("outboundWebhooks refuses endpoint management but not provider callbacks", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    for (const p of [
      "/api/companies/c1/webhooks",
      "/api/webhooks/events",
      `/api/webhooks/${id}`,
      `/api/webhooks/${id}/deliveries`,
      `/api/webhooks/${id}/test`,
    ]) {
      expect(only("outboundWebhooks", p), p).toBe("outboundWebhooks");
    }
    for (const p of ["/api/webhooks/einvoice/acube", "/api/webhooks/stripe", "/api/companies/c1"]) {
      expect(only("outboundWebhooks", p), p).toBeNull();
    }
  });
  it("thirdPartyConnectors refuses e-commerce and Sheets routes, keeps core", () => {
    for (const p of [
      "/api/integrations/ecommerce",
      "/api/integrations/ecommerce/connect",
      "/api/integrations/ecommerce/x/sync",
      "/api/integrations/google-sheets/export/invoices",
      "/api/admin/integrations/google-sheets/test",
    ]) {
      expect(only("thirdPartyConnectors", p), p).toBe("thirdPartyConnectors");
    }
    expect(only("thirdPartyConnectors", "/api/integrations/status")).toBeNull();
    expect(only("thirdPartyConnectors", "/api/companies/c1/invoices")).toBeNull();
  });
  it("socialLogin refuses OAuth routes and keeps password login", () => {
    for (const p of [
      "/api/auth/oauth/providers",
      "/api/auth/oauth/google/start",
      "/api/auth/oauth/microsoft/callback",
    ]) {
      expect(only("socialLogin", p), p).toBe("socialLogin");
    }
    expect(only("socialLogin", "/api/auth/login")).toBeNull();
    expect(only("socialLogin", "/api/auth/register")).toBeNull();
  });
  it("matches percent-encoded path segments the way the router decodes them", () => {
    const enc = "%300000000-0000-4000-8000-000000000001"; // %30 = "0"
    for (const p of [
      `/api/webhooks/${enc}`,
      `/api/webhooks/${enc}/test`,
      `/api/webhooks/${enc}/deliveries/${enc}/replay`,
    ]) {
      expect(only("outboundWebhooks", p), p).toBe("outboundWebhooks");
    }
    // an encoded letter in a static segment
    expect(only("outboundWebhooks", "/api/%77ebhooks/events")).toBe("outboundWebhooks");
    expect(only("socialLogin", "/api/auth/%6fauth/providers")).toBe("socialLogin");
    // %2F stays inside one segment: no boundary is created, so no group matches by smuggling
    expect(only("outboundWebhooks", "/api/companies%2Fc1/webhooks")).toBeNull();
    expect(only("outboundWebhooks", "/api/webhooks%2Fevents")).toBeNull();
    // a plan-gate :uuid rule (fixedAssets via the plan table is not :uuid; use matchGateRule)
    const rule = matchGateRule(PLAN_FEATURE_RULES, "PUT", `/api/webhooks/${enc}`);
    expect(rule?.feature).toBe("webhooks");
  });
  it("UUID_SEG accepts every spelling Postgres accepts for a uuid", () => {
    const hex = "0123456789abcdef0123456789abcdef";
    for (const id of [
      hex,
      hex.toUpperCase(),
      `{${hex}}`,
      "01234567-89ab-cdef-0123-456789abcdef",
      "0123-4567-89ab-cdef-0123-4567-89ab-cdef",
      "01234567-89abcdef-01234567-89abcdef",
      `{01234567-89ab-cdef-0123-456789abcdef}`,
    ]) {
      expect(UUID_SEG.test(id), id).toBe(true);
    }
    for (const word of [
      "stripe",
      "einvoice",
      "email-intake",
      "events",
      `{${hex}`,
      `${hex}}`,
      hex + "0",
    ]) {
      expect(UUID_SEG.test(word), word).toBe(false);
    }
    const bare = "00000000000040008000000000000001";
    expect(disabledFeatureForPath(`/api/webhooks/${bare}/test`, ["outboundWebhooks"])).toBe(
      "outboundWebhooks"
    );
    expect(disabledFeatureForPath("/api/webhooks/stripe", ["outboundWebhooks"])).toBeNull();
  });
  it("flags malformed percent sequences and the middleware answers 400", () => {
    expect(gateSegments("/api/webhooks/%zz").malformed).toBe(true);
    expect(gateSegments("/api/webhooks/%E0%A4%A").malformed).toBe(true);
    expect(gateSegments("/api/webhooks/%30").malformed).toBe(false);
    const out: { status?: number; body?: any; next: boolean } = { next: false };
    const res = {
      status(s: number) {
        out.status = s;
        return res;
      },
      json(b: unknown) {
        out.body = b;
        return res;
      },
    };
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    pilotFeatureExclusionPolicy(
      { method: "GET", baseUrl: "/api", path: "/webhooks/%zz" } as any,
      res as any,
      () => {
        out.next = true;
      }
    );
    delete process.env.DISABLED_FEATURES;
    expect(out.status).toBe(400);
    expect(out.body.code).toBe("BAD_PATH_ENCODING");
    expect(out.next).toBe(false);
  });
  it("smsMessaging has no route and the webhook retry job is pinned", () => {
    expect(only("smsMessaging", "/api/companies/c1/reminder-settings")).toBeNull();
    process.env.DISABLED_FEATURES = "outboundWebhooks";
    expect(jobDisabledByPilot("webhooks.deliveryRetry")).toBe(true);
    delete process.env.DISABLED_FEATURES;
    expect(jobDisabledByPilot("webhooks.deliveryRetry")).toBe(false);
  });
  it("hides the connector hub route", () => {
    expect(disabledIdForRoute("/integrations-hub", ["thirdPartyConnectors"])).toBe(
      "thirdPartyConnectors"
    );
    expect(disabledIdForRoute("/integrations-hub", ["payroll"])).toBeNull();
  });
});

describe("T-320 background jobs", () => {
  it("skips jobs of disabled features only", () => {
    process.env.DISABLED_FEATURES = "einvoiceTransmission,aiAssistant";
    expect(jobDisabledByPilot("einvoice.retry")).toBe(true);
    expect(jobDisabledByPilot("gl.autonomousClassificationScan")).toBe(true);
    expect(jobDisabledByPilot("payroll.expiryAlerts")).toBe(false);
    expect(jobDisabledByPilot("fx.rateFeed")).toBe(false);
    delete process.env.DISABLED_FEATURES;
    expect(jobDisabledByPilot("einvoice.retry")).toBe(false);
  });
  it("registerJob does not register a disabled feature's job", () => {
    resetJobs();
    const job = { name: "payroll.expiryAlerts", cron: "0 * * * *", run: () => undefined };
    process.env.DISABLED_FEATURES = "payroll";
    registerJob(job);
    expect(listJobs().map((j) => j.name)).not.toContain("payroll.expiryAlerts");
    delete process.env.DISABLED_FEATURES;
    registerJob(job);
    expect(listJobs().map((j) => j.name)).toContain("payroll.expiryAlerts");
    resetJobs();
  });
  it("every JOB_FEATURES key names a job that exists in the server source", () => {
    // Source inspection on purpose: jobs register inside route/service modules at boot, and
    // booting them all needs the full app. A renamed job would otherwise silently un-gate.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(join(process.cwd(), "server"));
    const sources = files
      .filter((f) => !f.endsWith("pilot-exclusions.ts"))
      .map((f) => readFileSync(f, "utf8"));
    for (const key of Object.keys(JOB_FEATURES)) {
      expect(
        sources.some((s) => s.includes(`"${key}"`)),
        key
      ).toBe(true);
    }
  }, 120_000);
  it("logs and excludes nothing when the variable is invalid at request time", () => {
    process.env.DISABLED_FEATURES = "nope";
    expect(disabledFeatureIds()).toEqual([]);
    delete process.env.DISABLED_FEATURES;
  });
});

describe("T-320 client routes and nav", () => {
  it("maps routes to disabled ids", () => {
    expect(disabledIdForRoute("/payroll/runs", ["payroll"])).toBe("payroll");
    expect(disabledIdForRoute("/assistant", ["payroll"])).toBeNull();
    expect(disabledIdForRoute("/firm/email-intake", ["documentIntake"])).toBe("documentIntake");
    expect(disabledIdForRoute("/invoices", ["payroll", "aiAssistant"])).toBeNull();
  });
  it("hides disabled entries and leaves core groups", () => {
    const groups = [...CUSTOMER_GROUPS, NRA_GROUP];
    const urls = (gs: typeof groups) => gs.flatMap((g) => [g.url, ...g.items.map((i) => i.url)]);
    expect(urls(groups)).toContain("/payroll");
    expect(urls(groups)).toContain("/assistant");
    expect(urls(groups)).toContain("/firm/email-intake");
    const out = hideDisabledGroups(groups, ["payroll", "aiAssistant", "documentIntake"]);
    const left = urls(out);
    for (const gone of ["/payroll", "/assistant", "/firm/email-intake", "/firm/document-chasing"]) {
      expect(left).not.toContain(gone);
    }
    for (const kept of ["/invoices", "/bank-reconciliation", "/reports"])
      expect(left).toContain(kept);
    expect(hideDisabledGroups(groups, [])).toBe(groups);
  });
});
