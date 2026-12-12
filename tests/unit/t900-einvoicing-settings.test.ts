// @vitest-environment jsdom
// T-900: company go-live date and turnover band render only inside "Scope and go-live",
// never in EInvoiceProviderCard / ProviderFacts or as a row highlight in MandateTimeline.
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockPerm = vi.hoisted(() => ({ canEdit: true }));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ can: () => mockPerm.canEdit, gate: () => ({}) }),
}));
vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ company: { id: "c1", name: "Pearl" }, companyId: "c1" }),
}));
vi.mock("@/components/TrialBanner", () => ({ TrialBanner: () => null }));
vi.mock("@/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: unknown }) =>
    createElement("div", null, children as never),
}));
vi.mock("@/components/einvoice/EInvoicePartnerCard", () => ({ EInvoicePartnerCard: () => null }));

import EInvoicingSettings from "../../client/src/pages/EInvoicingSettings";
import { clearCsrfToken } from "../../client/src/lib/csrf";
import { formatDate } from "../../client/src/lib/format-date";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const COMPANY_GO_LIVE = "2027-04-15";

const TIMELINE = {
  large: { appointAspBy: "2026-07-31", goLive: "2027-01-01" },
  standard: { appointAspBy: "2027-03-31", goLive: "2027-07-01" },
  government: { appointAspBy: "2027-03-31", goLive: "2027-10-01" },
};

const settingsView = () => ({
  companyId: "c1",
  identity: {
    trn: "100123456700003",
    peppolParticipantId: "1001234567",
    peppolScheme: "0235",
    participantIdFallback: "1001234567",
    tradeLicenceNo: "TL-900",
    tradeLicenceAuthority: "DED",
    einvoicePayeeIban: "AE070331234567890123456",
    einvoicePaymentMeansCode: "30",
  },
  scope: {
    scope: "b2b",
    band: "large",
    suggestedBand: null,
    bandSource: "stored",
    goLiveDate: COMPANY_GO_LIVE,
    appointAspBy: "2026-07-31",
    mandatory: false,
    daysToGoLive: 120,
  },
  asp: {
    capability: { status: "not_configured", externalAction: { en: "", ar: "" } },
    configured: false,
    connected: false,
    provider: { name: null, environment: null, error: null },
  },
  inbound: { enabled: false, endpoint: "", providerCallbackUrl: null },
  validation: { xsd: true, schematron: true, schematronVersion: "1.0.5" },
});

const neutralProviderView = () => ({
  provider: null,
  status: "not_selected",
  registerUrl: "https://mof.gov.ae/register",
  tin: "1001234567",
  goLive: {
    goLiveDate: COMPANY_GO_LIVE,
    appointAspBy: "2026-07-31",
    band: "large",
    timeline: TIMELINE,
    reportWindowDays: 14,
  },
});

const acubeProviderView = () => ({
  provider: {
    id: "acube",
    displayName: "A-Cube",
    legalName: "Platform ACube Technologies LLC",
    accreditationNumber: "188961",
    registerUrl: "https://mof.gov.ae/register",
    environment: "sandbox",
  },
  status: "configured",
  registerUrl: "https://mof.gov.ae/register",
  tin: "1001234567",
  goLive: {
    goLiveDate: COMPANY_GO_LIVE,
    appointAspBy: "2026-07-31",
    band: "large",
    timeline: TIMELINE,
    reportWindowDays: 14,
  },
});

const acubeConnectionView = () => ({
  configured: true,
  environment: "sandbox",
  accreditationNumber: "188961",
  registerUrl: "https://mof.gov.ae/register",
  emaraTaxListing: "Platform ACube Technologies LLC",
  tin: "1001234567",
  legalEntity: null,
  canSend: false,
  steps: [
    { key: "reserve", state: "current" },
    { key: "approve", state: "todo" },
    { key: "synced", state: "todo" },
  ],
  goLive: {
    goLiveDate: COMPANY_GO_LIVE,
    appointAspBy: "2026-07-31",
    band: "large",
    timeline: TIMELINE,
    reportWindowDays: 14,
  },
});

let root: Root;
let container: HTMLElement;
let settingsResponse: () => Promise<Response>;
let providerPayload: unknown;
let acubePayload: unknown;
let putCalls: Array<{ url: string; body: Record<string, unknown> }>;

async function mountSettings(locale: "en" | "ar" = "en") {
  await loadLocale(locale);
  useI18n.setState({ locale });
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(EInvoicingSettings))
    );
  });
}

async function renderSettings(readySelector: string, locale: "en" | "ar" = "en") {
  await mountSettings(locale);
  await vi.waitFor(
    () => {
      expect(container.querySelector("[data-testid='einvoice-band']")).not.toBeNull();
      expect(container.querySelector(readySelector)).not.toBeNull();
    },
    { timeout: 15_000 }
  );
}

function findScopeCard(locale: "en" | "ar" = "en") {
  const heading = locale === "ar" ? "النطاق وموعد التطبيق" : "Scope and go-live";
  const cards = [...container.querySelectorAll(".shadcn-card")];
  const scopeCard = cards.find((c) => c.textContent?.includes(heading));
  return { cards, scopeCard };
}

beforeEach(() => {
  queryClient.clear();
  clearCsrfToken();
  mockPerm.canEdit = true;
  settingsResponse = () => Promise.resolve(json(settingsView()));
  providerPayload = neutralProviderView();
  acubePayload = acubeConnectionView();
  putCalls = [];
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/api/csrf-token")) {
        return Promise.resolve(json({ csrfToken: "test-csrf-token" }));
      }
      if (method === "PUT" && url.includes("/einvoicing/settings")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        putCalls.push({ url, body });
        return Promise.resolve(json({ ok: true }));
      }
      if (url.includes("/einvoicing/settings")) return settingsResponse();
      if (url.includes("/einvoicing/provider")) return Promise.resolve(json(providerPayload));
      if (url.includes("/einvoicing/acube")) return Promise.resolve(json(acubePayload));
      return Promise.resolve(json({ items: [] }));
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  useI18n.setState({ locale: "en" });
  container.remove();
  vi.unstubAllGlobals();
});

describe("T-900 e-invoicing settings scope and provider cards", { timeout: 30_000 }, () => {
  it("renders company go-live date and band only in Scope and go-live (neutral)", async () => {
    await renderSettings("[data-testid='provider-register-link']");

    const { cards, scopeCard } = findScopeCard();
    expect(scopeCard).toBeDefined();

    const bandSelects = container.querySelectorAll("[data-testid='einvoice-band']");
    expect(bandSelects).toHaveLength(1);
    expect(scopeCard!.contains(bandSelects[0])).toBe(true);
    expect(scopeCard!.textContent).toContain(formatDate(COMPANY_GO_LIVE, "en"));
    expect(scopeCard!.textContent).toContain(formatDate("2026-07-31", "en"));
    expect(scopeCard!.textContent).not.toContain(COMPANY_GO_LIVE);
    expect(scopeCard!.textContent).not.toContain("2026-07-31");
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();

    for (const card of cards) {
      if (card === scopeCard) continue;
      expect(card.textContent).not.toContain(COMPANY_GO_LIVE);
      expect(card.textContent).not.toContain("15 Apr 2027");
      expect(card.querySelector("[data-testid='einvoice-band']")).toBeNull();
    }

    expect(container.querySelectorAll("[data-testid$='-go-live']")).toHaveLength(0);

    const providerCard = container.querySelector("[data-testid='einvoice-provider-card']");
    expect(providerCard).not.toBeNull();
    const factsList = providerCard!.querySelector("dl");
    expect(factsList?.className).toContain("sm:grid-cols-2");
    expect(factsList?.querySelectorAll("dt")).toHaveLength(2);
    expect(providerCard!.querySelector("[data-testid='provider-register-link']")).not.toBeNull();
  });

  it("omits *-go-live facts on A-Cube card while keeping accreditation and register", async () => {
    providerPayload = acubeProviderView();
    await renderSettings("[data-testid='acube-register-link']");

    const { cards, scopeCard } = findScopeCard();
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.textContent).toContain(formatDate(COMPANY_GO_LIVE, "en"));
    expect(scopeCard!.textContent).not.toContain(COMPANY_GO_LIVE);
    expect(scopeCard!.querySelector("[data-testid='einvoice-band']")).not.toBeNull();
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();

    for (const card of cards) {
      if (card === scopeCard) continue;
      expect(card.textContent).not.toContain(COMPANY_GO_LIVE);
      expect(card.textContent).not.toContain("15 Apr 2027");
      expect(card.querySelector("[data-testid='einvoice-band']")).toBeNull();
    }

    expect(container.querySelectorAll("[data-testid$='-go-live']")).toHaveLength(0);

    const acubeCard = container.querySelector("[data-testid='acube-connect-card']");
    expect(acubeCard).not.toBeNull();
    expect(acubeCard!.querySelector("[data-testid='acube-accreditation']")?.textContent).toContain(
      "188961"
    );
    expect(acubeCard!.querySelector("[data-testid='acube-register-link']")).not.toBeNull();
  });

  it("lists all three timeline bands with no bg-muted/50 highlight (neutral)", async () => {
    await renderSettings("[data-testid='provider-register-link']");

    const disclosureTrigger = container.querySelector<HTMLButtonElement>(
      "[data-testid='provider-guide-disclosure'] > button"
    );
    expect(disclosureTrigger).not.toBeNull();
    await act(async () => {
      disclosureTrigger!.click();
    });

    const rows = [
      ...container.querySelectorAll<HTMLTableRowElement>(
        "[data-testid='provider-timeline'] tbody tr"
      ),
    ];
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("Revenue of AED 50 million or more");
    expect(rows[0].textContent).toContain("1 Jan 2027");
    expect(rows[1].textContent).toContain("Revenue below AED 50 million");
    expect(rows[1].textContent).toContain("1 Jul 2027");
    expect(rows[2].textContent).toContain("Government entities");
    expect(rows[2].textContent).toContain("1 Oct 2027");
    for (const row of rows) {
      expect(row.className).not.toContain("bg-muted/50");
    }
    expect(
      container.querySelector("[data-testid='provider-report-window']")?.textContent
    ).toContain("14 days");
  });

  it("lists all three timeline bands with no bg-muted/50 highlight (A-Cube)", async () => {
    providerPayload = acubeProviderView();
    await renderSettings("[data-testid='acube-register-link']");

    const disclosureTrigger = container.querySelector<HTMLButtonElement>(
      "[data-testid='acube-guide-disclosure'] > button"
    );
    expect(disclosureTrigger).not.toBeNull();
    await act(async () => {
      disclosureTrigger!.click();
    });

    const rows = [
      ...container.querySelectorAll<HTMLTableRowElement>("[data-testid='acube-timeline'] tbody tr"),
    ];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.className).not.toContain("bg-muted/50");
    }
    expect(container.querySelector("[data-testid='acube-report-window']")?.textContent).toContain(
      "14 days"
    );
  });

  it("posts einvoiceScope, einvoiceTurnoverBand and einvoiceGoLiveDate on save", async () => {
    await renderSettings("[data-testid='provider-register-link']");

    const saveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Save"
    );
    expect(saveBtn).toBeDefined();

    await act(async () => {
      saveBtn!.click();
    });
    await vi.waitFor(() => {
      expect(putCalls).toHaveLength(1);
    });
    expect(putCalls[0].url).toBe("/api/companies/c1/einvoicing/settings");
    expect(putCalls[0].body).toMatchObject({
      einvoiceScope: "b2b",
      einvoiceTurnoverBand: "large",
    });
    expect("einvoiceGoLiveDate" in putCalls[0].body).toBe(false);

    const goLiveBtn = container.querySelector<HTMLButtonElement>("#golive");
    expect(goLiveBtn).not.toBeNull();
    await act(async () => {
      goLiveBtn!.click();
    });
    await vi.waitFor(() => {
      const day15 = [...document.querySelectorAll<HTMLButtonElement>('button[name="day"]')].find(
        (b) => b.textContent?.trim() === "15" && !b.className.includes("day-outside")
      );
      expect(day15).toBeDefined();
    });
    const day15 = [...document.querySelectorAll<HTMLButtonElement>('button[name="day"]')].find(
      (b) => b.textContent?.trim() === "15" && !b.className.includes("day-outside")
    )!;
    await act(async () => {
      day15.click();
    });

    await act(async () => {
      saveBtn!.click();
    });
    await vi.waitFor(() => {
      expect(putCalls).toHaveLength(2);
    });
    expect(putCalls[1].body).toMatchObject({
      einvoiceScope: "b2b",
      einvoiceTurnoverBand: "large",
    });
    expect(putCalls[1].body.einvoiceGoLiveDate).toMatch(/^\d{4}-\d{2}-15$/);
  });

  it("formats scope dates in EN and AR without raw ISO strings and keeps calendar dates unshifted", async () => {
    expect(formatDate("2027-01-01")).toBe("1 Jan 2027");
    expect(formatDate("2027-01-01", "ar")).toBe("1 يناير 2027");

    await renderSettings("[data-testid='provider-register-link']", "ar");

    const { scopeCard } = findScopeCard("ar");
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.textContent).toContain(formatDate(COMPANY_GO_LIVE, "ar"));
    expect(scopeCard!.textContent).toContain(formatDate("2026-07-31", "ar"));
    expect(scopeCard!.textContent).not.toContain(COMPANY_GO_LIVE);
    expect(scopeCard!.textContent).not.toContain("2026-07-31");
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
  });

  it("shows the editable band prompt and hides dates and badge when saved band is null (EN and AR)", async () => {
    const unset = {
      ...settingsView(),
      scope: {
        scope: "b2b",
        band: null,
        suggestedBand: "large",
        bandSource: "ct_profile",
        goLiveDate: null,
        appointAspBy: null,
        mandatory: false,
        daysToGoLive: null,
      },
    };
    settingsResponse = () => Promise.resolve(json(unset));
    mockPerm.canEdit = true;

    await renderSettings("[data-testid='provider-register-link']", "en");

    const enScope = findScopeCard("en").scopeCard;
    expect(enScope).toBeDefined();
    expect(
      enScope!.querySelector("[data-testid='einvoice-band-prompt']")?.textContent?.trim()
    ).toBe("Choose a turnover band and save to see your go-live and appoint-by dates.");
    expect(enScope!.querySelector("[data-testid='einvoice-band-hint']")).not.toBeNull();
    expect(enScope!.textContent).not.toContain("Go-live:");
    expect(enScope!.textContent).not.toContain("Appoint an ASP by");
    expect(enScope!.textContent).not.toContain("Days to go-live");
    expect(enScope!.textContent).not.toContain("Mandatory now");
    expect(enScope!.textContent).not.toContain("Not yet mandatory");

    await act(async () => {
      await loadLocale("ar");
      useI18n.setState({ locale: "ar" });
    });

    const arScope = findScopeCard("ar").scopeCard;
    expect(arScope).toBeDefined();
    expect(
      arScope!.querySelector("[data-testid='einvoice-band-prompt']")?.textContent?.trim()
    ).toBe("اختر شريحة إيرادات واحفظ لعرض موعد التطبيق وموعد تعيين مزود الخدمة.");
    expect(arScope!.querySelector("[data-testid='einvoice-band-hint']")).not.toBeNull();
    expect(arScope!.textContent).not.toContain("موعد التطبيق:");
    expect(arScope!.textContent).not.toContain("تعيين مزود الخدمة قبل");
    expect(arScope!.textContent).not.toContain("الأيام المتبقية");
    expect(arScope!.textContent).not.toContain("إلزامي الآن");
    expect(arScope!.textContent).not.toContain("غير إلزامي بعد");
  });

  it("shows the read-only band prompt when saved band is null and canEdit is false (EN and AR)", async () => {
    const unset = {
      ...settingsView(),
      scope: {
        scope: "b2b",
        band: null,
        suggestedBand: null,
        bandSource: null,
        goLiveDate: null,
        appointAspBy: null,
        mandatory: false,
        daysToGoLive: null,
      },
    };
    settingsResponse = () => Promise.resolve(json(unset));
    mockPerm.canEdit = false;

    await renderSettings("[data-testid='provider-register-link']", "en");

    const enScope = findScopeCard("en").scopeCard;
    expect(enScope).toBeDefined();
    expect(
      enScope!.querySelector("[data-testid='einvoice-band-prompt']")?.textContent?.trim()
    ).toBe("No turnover band is set yet, so your dates are not shown.");
    expect(enScope!.textContent).not.toContain("Go-live:");
    expect(enScope!.textContent).not.toContain("Appoint an ASP by");
    expect(enScope!.textContent).not.toContain("Days to go-live");
    expect(enScope!.textContent).not.toContain("Mandatory now");
    expect(enScope!.textContent).not.toContain("Not yet mandatory");

    await act(async () => {
      await loadLocale("ar");
      useI18n.setState({ locale: "ar" });
    });

    const arScope = findScopeCard("ar").scopeCard;
    expect(arScope).toBeDefined();
    expect(
      arScope!.querySelector("[data-testid='einvoice-band-prompt']")?.textContent?.trim()
    ).toBe("لم تُحدَّد شريحة إيرادات بعد، لذلك لا تظهر مواعيدك.");
    expect(arScope!.textContent).not.toContain("موعد التطبيق:");
    expect(arScope!.textContent).not.toContain("تعيين مزود الخدمة قبل");
    expect(arScope!.textContent).not.toContain("الأيام المتبقية");
    expect(arScope!.textContent).not.toContain("إلزامي الآن");
    expect(arScope!.textContent).not.toContain("غير إلزامي بعد");
  });

  it("shows override go-live date and Mandatory now badge when band is null (EN)", async () => {
    const overrideGoLive = "2026-06-01";
    const overridden = {
      ...settingsView(),
      scope: {
        scope: "b2b",
        band: null,
        suggestedBand: null,
        bandSource: null,
        goLiveDate: overrideGoLive,
        appointAspBy: null,
        mandatory: true,
        daysToGoLive: 0,
      },
    };
    settingsResponse = () => Promise.resolve(json(overridden));

    await renderSettings("[data-testid='provider-register-link']", "en");

    const { scopeCard } = findScopeCard("en");
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(scopeCard!.textContent).toContain(`Go-live: ${formatDate(overrideGoLive, "en")}`);
    expect(scopeCard!.textContent).not.toContain(overrideGoLive);
    expect(scopeCard!.textContent).toContain("Appoint an ASP by: —");
    expect(scopeCard!.textContent).toContain("Days to go-live: 0");
    expect(scopeCard!.textContent).toContain("Mandatory now");
    expect(scopeCard!.textContent).not.toContain("Not yet mandatory");
  });

  it("shows override go-live date and Mandatory now badge when band is null (AR)", async () => {
    const overrideGoLive = "2026-06-01";
    const overridden = {
      ...settingsView(),
      scope: {
        scope: "b2b",
        band: null,
        suggestedBand: null,
        bandSource: null,
        goLiveDate: overrideGoLive,
        appointAspBy: null,
        mandatory: true,
        daysToGoLive: 0,
      },
    };
    settingsResponse = () => Promise.resolve(json(overridden));

    await renderSettings("[data-testid='provider-register-link']", "ar");

    const { scopeCard } = findScopeCard("ar");
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(scopeCard!.textContent).toContain(`موعد التطبيق: ${formatDate(overrideGoLive, "ar")}`);
    expect(scopeCard!.textContent).not.toContain(overrideGoLive);
    expect(scopeCard!.textContent).toContain("تعيين مزود الخدمة قبل: —");
    expect(scopeCard!.textContent).toContain("الأيام المتبقية: 0");
    expect(scopeCard!.textContent).toContain("إلزامي الآن");
    expect(scopeCard!.textContent).not.toContain("غير إلزامي بعد");
  });

  it("does not ask for a turnover band when the e-invoicing scope is none (EN)", async () => {
    const outOfScope = {
      ...settingsView(),
      scope: {
        scope: "none",
        band: null,
        suggestedBand: null,
        bandSource: null,
        goLiveDate: null,
        appointAspBy: null,
        mandatory: false,
        daysToGoLive: null,
      },
    };
    settingsResponse = () => Promise.resolve(json(outOfScope));

    await renderSettings("[data-testid='provider-register-link']", "en");

    const { scopeCard } = findScopeCard("en");
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(scopeCard!.textContent).toContain("Go-live: —");
    expect(scopeCard!.textContent).toContain("Appoint an ASP by: —");
    expect(scopeCard!.textContent).toContain("Days to go-live: —");
    expect(scopeCard!.textContent).toContain("Not yet mandatory");
    expect(scopeCard!.textContent).not.toContain("Mandatory now");
  });

  it("does not ask for a turnover band when the e-invoicing scope is none (AR)", async () => {
    const outOfScope = {
      ...settingsView(),
      scope: {
        scope: "none",
        band: null,
        suggestedBand: null,
        bandSource: null,
        goLiveDate: null,
        appointAspBy: null,
        mandatory: false,
        daysToGoLive: null,
      },
    };
    settingsResponse = () => Promise.resolve(json(outOfScope));

    await renderSettings("[data-testid='provider-register-link']", "ar");

    const { scopeCard } = findScopeCard("ar");
    expect(scopeCard).toBeDefined();
    expect(scopeCard!.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(scopeCard!.textContent).toContain("موعد التطبيق: —");
    expect(scopeCard!.textContent).toContain("تعيين مزود الخدمة قبل: —");
    expect(scopeCard!.textContent).toContain("الأيام المتبقية: —");
    expect(scopeCard!.textContent).toContain("غير إلزامي بعد");
    expect(scopeCard!.textContent).not.toContain("إلزامي الآن");
  });

  it("hides the band prompt and renders no 'none' wording while loading or after a failed read", async () => {
    settingsResponse = () => new Promise<Response>(() => {});
    await mountSettings("en");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Loading…");
    });
    expect(container.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(container.textContent).not.toContain("No turnover band");
    expect(container.textContent).not.toContain("Choose a turnover band");
    expect(container.textContent).not.toContain("None yet");

    await act(async () => root.unmount());
    queryClient.clear();
    root = createRoot(container);

    settingsResponse = () =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "Failed" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        })
      );
    await mountSettings("en");

    await vi.waitFor(
      () => {
        expect(container.querySelector("[role='alert']")?.textContent).toContain(
          "Could not load this list."
        );
      },
      { timeout: 15_000 }
    );
    expect(container.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(container.textContent).not.toContain("No turnover band");
    expect(container.textContent).not.toContain("Choose a turnover band");
    expect(container.textContent).not.toContain("None yet");

    await act(async () => {
      await loadLocale("ar");
      useI18n.setState({ locale: "ar" });
    });
    expect(container.querySelector("[role='alert']")?.textContent).toContain(
      "تعذّر تحميل هذه القائمة."
    );
    expect(container.querySelector("[data-testid='einvoice-band-prompt']")).toBeNull();
    expect(container.textContent).not.toContain("لم تُحدَّد شريحة");
    expect(container.textContent).not.toContain("اختر شريحة");
    expect(container.textContent).not.toContain("لا يوجد بعد");
  });

  it("keeps both einvoicing locale catalogs valid JSON without dead goLive keys", () => {
    // Directly parses the locale JSON catalogs because removed unused keys have no runtime UI surface.
    for (const rel of [
      "client/src/locales/en/einvoicing.json",
      "client/src/locales/ar/einvoicing.json",
    ]) {
      const raw = readFileSync(path.join(process.cwd(), rel), "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      expect(parsed).toBeTypeOf("object");
      expect("einvoicing.goLive" in parsed).toBe(false);
      expect("einvoicing.goLiveUnset" in parsed).toBe(false);
    }
  });
});
