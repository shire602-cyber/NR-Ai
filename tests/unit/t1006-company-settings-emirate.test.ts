// @vitest-environment jsdom
/**
 * T-1006: a company with no emirate (NULL) must stay NULL when another address field is saved.
 * The main form shows an empty "Select emirate" placeholder instead of hydrating "dubai", and
 * the tax identity card on this page no longer carries a second emirate select.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  apiCalls,
  byTestId,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  pickOption,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, canWrite: () => true, isLoading: false }),
}));

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW = {
  id: COMPANY_ID,
  name: "Synthetic Trading LLC",
  baseCurrency: "AED",
  trnVatNumber: "100123456789012",
  locale: "en",
  emirate: null as string | null,
  addressStreet: "Old Street",
  addressCountry: "AE",
  legalStructure: "LLC",
  businessAddress: "Office 1204, Dubai",
};

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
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
beforeEach(() => {
  resetHarness();
  setFixtures({ [`/api/companies/${COMPANY_ID}`]: ROW });
});
afterEach(async () => {
  await unmountPage();
  useI18n.getState().setLocale("en");
});

async function open() {
  const { default: CompanySettings } = await import("../../client/src/pages/CompanySettings");
  await renderPage(CompanySettings);
  await flushUntil(
    () =>
      (document.querySelector('[data-testid="input-address-street"]') as HTMLInputElement | null)
        ?.value === "Old Street"
  );
}

describe("T-1006 company settings emirate", () => {
  it("does not invent an emirate when a NULL-emirate company saves a new street", async () => {
    await open();
    await type(byTestId("input-address-street"), "New Street");
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    const patches = apiCalls("PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ addressStreet: "New Street" });
    const emirate = (patches[0].body as Record<string, unknown>).emirate;
    expect(emirate === undefined || emirate === null).toBe(true);
    expect(emirate).not.toBe("dubai");
    expect(emirate).not.toBe("");
  });

  it("shows the placeholder, and sends the emirate once the user picks one", async () => {
    await open();
    expect(byTestId("select-emirate")?.textContent).toContain("Select");
    await pickOption(byTestId("select-emirate"), /Sharjah/);
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    expect(apiCalls("PATCH")[0].body).toMatchObject({ emirate: "sharjah" });
  });

  it("has one emirate control on the page (the tax identity card no longer repeats it)", async () => {
    await open();
    await flush(30);
    expect(document.querySelectorAll('[data-testid="tax-id-emirate"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="select-emirate"]')).toHaveLength(1);
  });

  it("sends the stored emirate unchanged when another address field is saved", async () => {
    setFixtures({ [`/api/companies/${COMPANY_ID}`]: { ...ROW, emirate: "sharjah" } });
    await open();
    await type(byTestId("input-address-street"), "Another Street");
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    const patches = apiCalls("PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ addressStreet: "Another Street", emirate: "sharjah" });
  });

  it("never sends emirate from the tax identity card's PUT on this page", async () => {
    setFixtures({
      [`/api/companies/${COMPANY_ID}`]: { ...ROW, emirate: "sharjah" },
      [`/api/companies/${COMPANY_ID}/einvoicing/identity`]: {
        legalName: "Synthetic Trading LLC",
        legalNameAr: null,
        displayName: "Synthetic Trading",
        einvoiceTin: "1001234567",
        effectiveTin: "1001234567",
        tinSuggestion: null,
        tinSource: "stored",
        sellerIdType: null,
        sellerIdNumber: null,
        sellerIdCountry: null,
        tradeLicenceAuthority: null,
        sellerLegalId: null,
        addressStreet: "Old Street",
        addressDistrict: null,
        addressCity: "Dubai",
        addressPoBox: null,
        addressAr: null,
        emirate: "sharjah",
        missing: [],
      },
    });
    await open();
    await flushUntil(() => !!document.querySelector("#company-tax-id-tin"));
    await type(document.querySelector("#company-tax-id-tin"), "1009999999");
    await flush(5);
    await submit(byTestId("button-save-tax-identity"));
    await flush(20);
    const puts = apiCalls("PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toMatchObject({ einvoiceTin: "1009999999" });
    expect(puts[0].body).not.toHaveProperty("emirate");
  });
});
