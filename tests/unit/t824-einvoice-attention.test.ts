// @vitest-environment jsdom
/**
 * T-824: failed or rejected e-documents (and inbound errors) live in the non-default Documents
 * tab; the default Setup tab must show a count badge and an alert that switches to it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import {
  COMPANY,
  COMPANY_ID,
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

const fixtures = (docs: unknown[], inboundRows: unknown[]) => ({
  ...access("owner"),
  [`${C}/einvoicing/settings`]: settingsView,
  [`${C}/einvoicing/documents`]: { items: docs },
  [`${C}/einvoicing/archive`]: { items: [] },
  [`${C}/einvoicing/inbound`]: { items: inboundRows },
});

async function renderEinv(docs: unknown[], inboundRows: unknown[] = []) {
  setFixtures(fixtures(docs, inboundRows));
  const mod = await import("../../client/src/pages/EInvoicingSettings");
  await renderPage(mod.default);
  await flush(5);
}

const doc = (id: string, status: string) => ({ id, invoiceId: id, invoiceNumber: id, status });

describe("T-824 e-invoicing attention on the default Setup tab", () => {
  it("shows a badge and an alert for a rejected document, and the alert opens Documents", async () => {
    await renderEinv([doc("INV-1", "rejected"), doc("INV-2", "accepted")]);
    const badge = document.querySelector('[data-testid="einvoicing-documents-attention-badge"]');
    expect(badge?.textContent).toBe("1");
    const alert = document.querySelector('[data-testid="einvoicing-attention-alert"]');
    expect(alert?.textContent).toContain("1 e-invoices need attention");
    await click(document.querySelector('[data-testid="einvoicing-attention-view"]'));
    const tab = document.querySelector('[data-testid="einvoicing-tab-documents"]');
    expect(tab?.getAttribute("data-state")).toBe("active");
  });

  it("counts failed documents and inbound errors together", async () => {
    await renderEinv(
      [doc("INV-1", "failed")],
      [
        { id: "i1", error: "bad" },
        { id: "i2", error: null },
      ]
    );
    const badge = document.querySelector('[data-testid="einvoicing-documents-attention-badge"]');
    expect(badge?.textContent).toBe("2");
  });

  it("shows nothing when no document needs attention", async () => {
    await renderEinv([doc("INV-1", "accepted")]);
    expect(document.querySelector('[data-testid="einvoicing-attention-alert"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="einvoicing-documents-attention-badge"]')
    ).toBeNull();
  });
});
