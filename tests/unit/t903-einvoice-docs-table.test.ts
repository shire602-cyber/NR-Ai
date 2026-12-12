// @vitest-environment jsdom
/**
 * T-903: Invoice e-documents table presentation on the Documents tab — 3 columns (Invoice, Status,
 * Validation), Attempts/Next retry on rows that have them, technical details collapsed in
 * Disclosure, and full UUID fallback when invoiceNumber is absent.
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
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { formatDate } from "../../client/src/lib/format-date";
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
  useI18n.setState({ locale: "en" });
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

const failedDoc = {
  id: "doc-failed",
  invoiceId: "8f3c2a10-5b7e-4d21-9c3a-1e2f3a4b5c6d",
  invoiceNumber: "INV-2026-001",
  status: "failed",
  attempts: 3,
  nextRetryAt: null,
  lastError: "Provider timeout",
  xmlHash: "ab12cd34ef56",
  validation: {
    valid: false,
    xsd: { available: true, valid: true, errorCount: 0, errors: [] },
    schematron: {
      available: true,
      valid: false,
      errorCount: 2,
      errors: [
        { id: "ibr-1", message: "x" },
        { id: "ibr-2", message: "y" },
      ],
    },
    rules: { available: true, valid: true, errorCount: 0, errors: [] },
  },
};

const queuedDoc = {
  id: "doc-queued",
  invoiceId: "7d6e5f4a-3b2c-4d1e-8f0a-9b8c7d6e5f4a",
  invoiceNumber: "INV-2026-002",
  status: "queued",
  attempts: 3,
  nextRetryAt: "2027-01-15T10:01:00.000Z",
  lastError: null,
  xmlHash: "cc33dd44",
  validation: null,
};

const acceptedDoc = {
  id: "doc-ok",
  invoiceId: "9a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d",
  invoiceNumber: null,
  status: "accepted",
  attempts: 1,
  nextRetryAt: null,
  lastError: null,
  xmlHash: "ff00ee11",
  validation: null,
};

const fixtures = (docs: unknown[], inboundRows: unknown[]) => ({
  ...access("owner"),
  [`${C}/einvoicing/settings`]: settingsView,
  [`${C}/einvoicing/documents`]: { items: docs },
  [`${C}/einvoicing/archive`]: { items: [] },
  [`${C}/einvoicing/inbound`]: { items: inboundRows },
});

async function renderEinv(
  docs: unknown[] = [failedDoc, queuedDoc, acceptedDoc],
  inboundRows: unknown[] = []
) {
  setFixtures(fixtures(docs, inboundRows));
  const mod = await import("../../client/src/pages/EInvoicingSettings");
  await renderPage(mod.default);
  await flush(5);
}

async function openDocumentsTable(
  docs: unknown[] = [failedDoc, queuedDoc, acceptedDoc],
  locale: "en" | "ar" = "en"
) {
  await loadLocale(locale);
  useI18n.setState({ locale });
  await renderEinv(docs);
  await click(document.querySelector('[data-testid="einvoicing-attention-view"]'));
  const panel = document.querySelector('[role="tabpanel"][data-state="active"]');
  expect(panel).not.toBeNull();
  const table = panel!.querySelector("table");
  expect(table).not.toBeNull();
  return table!;
}

describe("T-903 e-invoice documents table", () => {
  it("shows one Validation column and removes legacy retry and validation-layer headers", async () => {
    const table = await openDocumentsTable();
    const headers = [...table.querySelectorAll("thead th")].map((th) =>
      (th.textContent ?? "").trim()
    );
    expect(headers).toEqual(["Invoice", "Status", "Validation"]);
    expect(headers).not.toContain("Attempts");
    expect(headers).not.toContain("Next retry");
    expect(headers).not.toContain("UBL 2.1 XSD");
    expect(headers).not.toContain("PINT AE rule list");
  });

  it("shows Attempts and Next retry on rows that have them", async () => {
    const table = await openDocumentsTable();
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    const [failedRow, queuedRow, acceptedRow] = rows;

    expect(failedRow.textContent).toContain("Attempts");
    expect(failedRow.textContent).toContain("3");
    expect(failedRow.textContent).toContain("Next retry");
    expect(failedRow.textContent).toContain("Next retry: —");

    const expectedRetryDate = formatDate("2027-01-15T10:01:00.000Z", "en");
    expect(queuedRow.textContent).toContain("Attempts");
    expect(queuedRow.textContent).toContain("3");
    expect(queuedRow.textContent).toContain("Next retry");
    expect(queuedRow.textContent).toContain(expectedRetryDate);
    expect(queuedRow.textContent).not.toContain("Next retry: —");

    expect(acceptedRow.textContent).toContain("Attempts");
    expect(acceptedRow.textContent).toContain("1");
    expect(acceptedRow.textContent).not.toContain("Next retry");
    expect(acceptedRow.textContent).not.toContain("Scheduled send");
    expect(acceptedRow.textContent).not.toContain("Next attempt");
  });

  it("keeps technical details collapsed by default and reveals hash without scheme", async () => {
    const table = await openDocumentsTable();
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    const [failedRow] = rows;
    const details = failedRow.querySelector('[data-testid="einvoice-doc-technical-details"]');
    expect(details).not.toBeNull();
    const button = details!.querySelector("button");
    const region = details!.querySelector<HTMLElement>('[role="region"]');
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(region?.hidden).toBe(true);

    await click(button);

    expect(button?.getAttribute("aria-expanded")).toBe("true");
    expect(region?.hidden).toBe(false);
    expect(region?.textContent).toContain("ab12cd34ef56");
    expect(region?.textContent).not.toContain("0235");
  });

  it("shows validation layers and schematron error count in the Validation cell", async () => {
    const table = await openDocumentsTable();
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    const [failedRow] = rows;
    const cells = [...failedRow.querySelectorAll("td")];
    const validationCell = cells[cells.length - 1];
    expect(validationCell).toBeDefined();
    expect(validationCell.textContent).toContain("XSD");
    expect(validationCell.textContent).toContain("PINT AE schematron");
    expect(validationCell.textContent).toContain("PINT AE rule list");
    const schematronLine = [...validationCell.querySelectorAll("div")].find((div) =>
      (div.textContent ?? "").includes("PINT AE schematron")
    );
    expect(schematronLine?.textContent).toContain("2 errors");
  });

  it("shows invoiceNumber when present and full invoiceId UUID when absent", async () => {
    const table = await openDocumentsTable();
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(3);
    const [failedRow, queuedRow, acceptedRow] = rows;
    expect(failedRow.textContent).toContain("INV-2026-001");
    expect(failedRow.textContent).not.toContain("8f3c2a10-5b7e-4d21-9c3a-1e2f3a4b5c6d");
    expect(queuedRow.textContent).toContain("INV-2026-002");
    expect(queuedRow.textContent).not.toContain("7d6e5f4a-3b2c-4d1e-8f0a-9b8c7d6e5f4a");
    expect(acceptedRow.textContent).toContain("9a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d");
  });

  it("labels queued rows by attempts count in EN (Scheduled send, Next retry, Next attempt)", async () => {
    const queuedFirstSend = {
      ...queuedDoc,
      id: "doc-queued-0",
      invoiceNumber: "INV-2026-003",
      attempts: 0,
    };
    const queuedUndefinedAttempts = {
      ...queuedDoc,
      id: "doc-queued-undef",
      invoiceNumber: "INV-2026-004",
      attempts: undefined,
    };
    const queuedNullAttempts = {
      ...queuedDoc,
      id: "doc-queued-null",
      invoiceNumber: "INV-2026-005",
      attempts: null,
    };

    const table = await openDocumentsTable(
      [failedDoc, queuedFirstSend, queuedDoc, queuedUndefinedAttempts, queuedNullAttempts],
      "en"
    );
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(5);
    const [failedRow, firstSendRow, retryRow, undefRow, nullRow] = rows;
    const expectedDate = formatDate("2027-01-15T10:01:00.000Z", "en");

    expect(failedRow.textContent).toContain("Next retry: —");
    expect(failedRow.textContent).not.toContain("Scheduled send");
    expect(failedRow.textContent).not.toContain("Next attempt");

    expect(firstSendRow.textContent).toContain("Scheduled send");
    expect(firstSendRow.textContent).toContain(expectedDate);
    expect(firstSendRow.textContent).not.toContain("Next retry");
    expect(firstSendRow.textContent).not.toContain("Next attempt");
    expect(firstSendRow.textContent).not.toContain("Attempts");

    expect(retryRow.textContent).toContain("Attempts");
    expect(retryRow.textContent).toContain("3");
    expect(retryRow.textContent).toContain("Next retry");
    expect(retryRow.textContent).toContain(expectedDate);
    expect(retryRow.textContent).not.toContain("Scheduled send");
    expect(retryRow.textContent).not.toContain("Next attempt");

    expect(undefRow.textContent).toContain("Next attempt");
    expect(undefRow.textContent).toContain(expectedDate);
    expect(undefRow.textContent).not.toContain("Next retry");
    expect(undefRow.textContent).not.toContain("Scheduled send");
    expect(undefRow.textContent).not.toContain("Attempts");

    expect(nullRow.textContent).toContain("Next attempt");
    expect(nullRow.textContent).toContain(expectedDate);
    expect(nullRow.textContent).not.toContain("Next retry");
    expect(nullRow.textContent).not.toContain("Scheduled send");
    expect(nullRow.textContent).not.toContain("Attempts");
  });

  it("labels queued rows by attempts count in AR", async () => {
    const queuedFirstSend = {
      ...queuedDoc,
      id: "doc-queued-0",
      invoiceNumber: "INV-2026-003",
      attempts: 0,
    };
    const queuedUndefinedAttempts = {
      ...queuedDoc,
      id: "doc-queued-undef",
      invoiceNumber: "INV-2026-004",
      attempts: undefined,
    };
    const queuedNullAttempts = {
      ...queuedDoc,
      id: "doc-queued-null",
      invoiceNumber: "INV-2026-005",
      attempts: null,
    };

    const table = await openDocumentsTable(
      [failedDoc, queuedFirstSend, queuedDoc, queuedUndefinedAttempts, queuedNullAttempts],
      "ar"
    );
    const rows = [...table.querySelectorAll("tbody tr")];
    expect(rows).toHaveLength(5);
    const [failedRow, firstSendRow, retryRow, undefRow, nullRow] = rows;
    const expectedDate = formatDate("2027-01-15T10:01:00.000Z", "ar");

    expect(failedRow.textContent).toContain("المحاولة التالية: —");
    expect(failedRow.textContent).not.toContain("الإرسال المجدول");
    expect(failedRow.textContent).not.toContain("الإرسال التالي");

    expect(firstSendRow.textContent).toContain("الإرسال المجدول");
    expect(firstSendRow.textContent).toContain(expectedDate);
    expect(firstSendRow.textContent).not.toContain("المحاولة التالية");
    expect(firstSendRow.textContent).not.toContain("الإرسال التالي");
    expect(firstSendRow.textContent).not.toContain("المحاولات");

    expect(retryRow.textContent).toContain("المحاولات");
    expect(retryRow.textContent).toContain("3");
    expect(retryRow.textContent).toContain("المحاولة التالية");
    expect(retryRow.textContent).toContain(expectedDate);
    expect(retryRow.textContent).not.toContain("الإرسال المجدول");
    expect(retryRow.textContent).not.toContain("الإرسال التالي");

    expect(undefRow.textContent).toContain("الإرسال التالي");
    expect(undefRow.textContent).toContain(expectedDate);
    expect(undefRow.textContent).not.toContain("المحاولة التالية");
    expect(undefRow.textContent).not.toContain("الإرسال المجدول");
    expect(undefRow.textContent).not.toContain("المحاولات");

    expect(nullRow.textContent).toContain("الإرسال التالي");
    expect(nullRow.textContent).toContain(expectedDate);
    expect(nullRow.textContent).not.toContain("المحاولة التالية");
    expect(nullRow.textContent).not.toContain("الإرسال المجدول");
    expect(nullRow.textContent).not.toContain("المحاولات");
  });
});
