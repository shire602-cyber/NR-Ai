// @vitest-environment jsdom
/**
 * T-390: the corporate-tax year-end panel (external returns need tax.submit, the deferred-tax
 * journal needs ledger.post) and the e-invoicing settings Save (settings.company) offered write
 * controls to roles the server refuses (companyRolePolicy). Behaviour test: render the real
 * components as viewer / employee / owner and check the controls.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import {
  COMPANY,
  COMPANY_ID,
  apiCalls,
  buttonByText,
  click,
  flush,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ company: COMPANY, companyId: COMPANY_ID, isFirmContext: false }),
}));
vi.mock("../../client/src/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: unknown }) => createElement("div", null, children),
}));
vi.mock("../../client/src/components/einvoice/EInvoiceProviderCard", () => ({
  EInvoiceProviderCard: () => null,
}));
vi.mock("../../client/src/components/einvoice/EInvoicePartnerCard", () => ({
  EInvoicePartnerCard: () => null,
}));
vi.mock("../../client/src/components/TrialBanner", () => ({ TrialBanner: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const C = `/api/companies/${COMPANY_ID}`;

beforeAll(async () => {
  await loadLocale("en");
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});
beforeEach(() => resetHarness());
afterEach(async () => {
  await unmountPage();
});

const access = (role: CompanyRole) => ({
  [`${C}/team/me`]: {
    role,
    permissions: permissionsForRole(role),
    grantableRoles: [],
    viaFirmAccess: false,
  },
});

const settingsView = {
  identity: {
    trn: "100123456789012",
    peppolParticipantId: "1234567890",
    peppolScheme: "0235",
    participantIdFallback: null,
    tradeLicenceNo: null,
    tradeLicenceAuthority: null,
    einvoicePayeeIban: null,
    einvoicePaymentMeansCode: null,
  },
  scope: {
    scope: "b2b",
    band: "standard",
    goLiveDate: null,
    appointAspBy: null,
    mandatory: false,
    daysToGoLive: null,
  },
  asp: {
    capability: { status: "ok", externalAction: { en: "", ar: "" } },
    configured: false,
    connected: false,
    provider: { name: null, environment: null, error: null },
  },
  inbound: { enabled: false, endpoint: "", providerCallbackUrl: null },
  validation: { xsd: true, schematron: true, schematronVersion: "1" },
};

const fixtures = (role: CompanyRole) => ({
  ...access(role),
  [`${C}/corporate-tax/external-returns`]: [
    {
      id: "e1",
      taxPeriodStart: "2024-01-01",
      taxPeriodEnd: "2024-12-31",
      totalRevenue: 100,
      lossCarriedForward: 50,
      interestCarriedForward: 0,
      filingReference: "REF-1",
    },
  ],
  [`${C}/corporate-tax/deferred-tax`]: [],
  [`${C}/einvoicing/settings`]: settingsView,
  [`${C}/einvoicing/documents`]: { items: [] },
  [`${C}/einvoicing/archive`]: { items: [] },
  [`${C}/einvoicing/inbound`]: { items: [] },
});

const denied = (el: Element | null) => {
  expect(el, "control not found").not.toBeNull();
  expect((el as HTMLButtonElement).disabled).toBe(true);
  expect(el!.getAttribute("data-permission-denied")).toBe("true");
};

async function renderPanel(role: CompanyRole) {
  setFixtures(fixtures(role));
  const { CtYearEndPanel } = await import("../../client/src/pages/corporateTax/CtYearEndPanel");
  await renderPage(CtYearEndPanel, { companyId: COMPANY_ID });
  await flush(5);
}

async function renderEinv(role: CompanyRole) {
  setFixtures(fixtures(role));
  const mod = await import("../../client/src/pages/EInvoicingSettings");
  await renderPage(mod.default);
  await flush(5);
}

describe("T-390 corporate tax year-end panel", () => {
  for (const role of ["viewer", "employee"] as CompanyRole[]) {
    it(`disables add / remove / post for ${role}`, async () => {
      await renderPanel(role);
      denied(buttonByText(/^Add\b/i));
      denied(buttonByText(/^Remove$/i));
      denied(buttonByText(/^Post\b/i));
    });
  }

  it("keeps the controls enabled for an owner", async () => {
    await renderPanel("owner");
    for (const re of [/^Add\b/i, /^Remove$/i, /^Post\b/i]) {
      const b = buttonByText(re) as HTMLButtonElement | null;
      expect(b, String(re)).not.toBeNull();
      expect(b!.hasAttribute("data-permission-denied")).toBe(false);
    }
    // Remove is a plain click handler: it still calls DELETE for an owner.
    await click(buttonByText(/^Remove$/i));
    expect(apiCalls("DELETE").map((c) => c.url)).toContain(
      `${C}/corporate-tax/external-returns/e1`
    );
  });
});

describe("T-390 e-invoicing settings", () => {
  for (const role of ["viewer", "employee"] as CompanyRole[]) {
    it(`disables Save and the inputs for ${role}`, async () => {
      await renderEinv(role);
      denied(buttonByText(/^Save/i));
      expect((document.getElementById("pid") as HTMLInputElement).disabled).toBe(true);
      expect((document.getElementById("iban") as HTMLInputElement).disabled).toBe(true);
      await click(buttonByText(/^Save/i));
      expect(apiCalls("PUT")).toHaveLength(0);
    });
  }

  it("lets an owner edit and Save still calls PUT /einvoicing/settings", async () => {
    await renderEinv("owner");
    const save = buttonByText(/^Save/i) as HTMLButtonElement;
    expect(save).not.toBeNull();
    expect(save.disabled).toBe(false);
    expect((document.getElementById("pid") as HTMLInputElement).disabled).toBe(false);
    await click(save);
    expect(apiCalls("PUT").map((c) => c.url)).toContain(`${C}/einvoicing/settings`);
  });
});
