/** T-320: DISABLED_FEATURES parsing, path matching, job gating and nav hiding. */
import { describe, expect, it } from "vitest";
import {
  DISABLED_FEATURE_IDS,
  DisabledFeaturesError,
  disabledIdForRoute,
  parseDisabledFeatures,
} from "../../shared/pilot-exclusions";
import { disabledFeatureForPath } from "../../server/middleware/pilotFeatureExclusions";
import { jobDisabledByPilot } from "../../server/config/pilot-exclusions";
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
  it("accepts the five groups and plan-feature ids", () => {
    for (const id of [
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
  it("offers every non-core plan feature", () => {
    for (const f of PLAN_FEATURES) {
      expect(DISABLED_FEATURE_IDS.includes(f)).toBe(f !== "bookkeeping" && f !== "einvoiceCore");
    }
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
  it("uses the plan gate table for a plan-feature id, ignoring method", () => {
    expect(disabledFeatureForPath("/api/companies/c1/fixed-assets", ["fixedAssets"])).toBe(
      "fixedAssets"
    );
    expect(disabledFeatureForPath("/api/companies/c1/invoices", ["multiCurrency"])).toBeNull();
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
