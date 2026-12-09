// @vitest-environment jsdom
// T-1012: a band that is not stored (CT profile or CT revenue) is only a suggestion on the
// e-invoicing settings screen: never "current", and the source is named for the CT profile.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => true, gate: () => ({}) }),
}));
vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ company: { id: "c1", name: "Pearl" }, companyId: "c1" }),
}));
vi.mock("@/components/TrialBanner", () => ({ TrialBanner: () => null }));
vi.mock("@/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: unknown }) =>
    createElement("div", null, children as never),
}));
vi.mock("@/components/einvoice/EInvoiceProviderCard", () => ({ EInvoiceProviderCard: () => null }));
vi.mock("@/components/einvoice/EInvoicePartnerCard", () => ({ EInvoicePartnerCard: () => null }));

import EInvoicingSettings from "../../client/src/pages/EInvoicingSettings";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const view = (scope: Record<string, unknown>) => ({
  companyId: "c1",
  identity: {},
  scope: {
    scope: "b2b",
    band: null,
    suggestedBand: null,
    bandSource: "unset",
    goLiveDate: null,
    appointAspBy: null,
    mandatory: false,
    daysToGoLive: null,
    ...scope,
  },
  asp: { capability: { status: "x", externalAction: { en: "", ar: "" } }, configured: false },
  inbound: {},
  validation: {},
});

let root: Root;
let container: HTMLElement;
let settings: unknown;

async function render(locale: "en" | "ar" = "en") {
  await loadLocale(locale);
  useI18n.setState({ locale });
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(EInvoicingSettings))
    );
  });
  await vi.waitFor(() => {
    expect(container.querySelector("[data-testid='einvoice-band']")).not.toBeNull();
  });
}

beforeEach(() => {
  queryClient.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/einvoicing/settings")) return Promise.resolve(json(settings));
      return Promise.resolve(json({ items: [] }));
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const hint = () => container.querySelector("[data-testid='einvoice-band-hint']");

describe("T-1012 e-invoicing band hint", { timeout: 30_000 }, () => {
  it("names the corporate tax profile as the source of a suggested band", async () => {
    settings = view({ suggestedBand: "large", bandSource: "ct_profile" });
    await render();
    expect(hint()?.textContent).toContain("from your corporate tax profile");
    expect(hint()?.textContent).toContain("Suggested");
    expect(container.textContent).not.toContain("Current band");
  });

  it("shows a CT-revenue suggestion without naming the profile", async () => {
    settings = view({ suggestedBand: "standard", bandSource: "ct_revenue" });
    await render();
    expect(hint()?.textContent).toContain("Suggested");
    expect(hint()?.textContent).not.toContain("corporate tax profile");
  });

  it("shows no hint for a stored band or an unset band", async () => {
    settings = view({ band: "large", bandSource: "stored" });
    await render();
    expect(hint()).toBeNull();
  });

  it("reads in Arabic without the word for current", async () => {
    settings = view({ suggestedBand: "large", bandSource: "ct_profile" });
    await render("ar");
    expect(hint()?.textContent).toContain("من ملفك الضريبي لضريبة الشركات");
    expect(container.textContent).not.toContain("الحالية");
  });
});
