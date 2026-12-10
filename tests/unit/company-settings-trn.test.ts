// @vitest-environment jsdom
/**
 * T-308: Company Settings and a legacy TRN that does not start with 100. An unchanged stored TRN
 * is neither validated nor sent, so saving other fields works; an edited TRN follows the rule.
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

const LEGACY_TRN = "123456789012345";
const ROW = {
  id: COMPANY_ID,
  name: "Synthetic Trading LLC",
  baseCurrency: "AED",
  trnVatNumber: LEGACY_TRN,
  locale: "en",
  emirate: "dubai",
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
      (document.querySelector('[data-testid="input-trn"]') as HTMLInputElement | null)?.value ===
      LEGACY_TRN
  );
}

describe("company settings with a legacy non-100 TRN", () => {
  it("saves another field without sending or rejecting the stored TRN", async () => {
    await open();
    await type(byTestId("input-company-name"), "Edited Name");
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    const patches = apiCalls("PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ name: "Edited Name" });
    expect(patches[0].body).not.toHaveProperty("trnVatNumber");
    expect(document.body.textContent).not.toContain("TRN must");
  });

  it("refuses a changed TRN that does not start with 100, with the field error", async () => {
    await open();
    await type(byTestId("input-trn"), "999999999999999");
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    expect(apiCalls("PATCH")).toHaveLength(0);
    expect(document.body.textContent).toContain("start with 100");
  });

  it("sends a changed TRN that is valid, as plain digits", async () => {
    await open();
    await type(byTestId("input-trn"), "100-1234-5678-9012");
    await flush(5);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    const patches = apiCalls("PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ trnVatNumber: "100123456789012" });
  });
});
