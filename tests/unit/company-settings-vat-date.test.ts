// @vitest-environment jsdom
/**
 * T-1093: Company Settings asks for the VAT registration date when the company changes from not
 * registered to registered, in English and Arabic; an already registered company with no date
 * still saves.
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
  pickDate,
  pickOption,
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

const EN =
  "Enter the VAT registration date when a company changes from not registered to registered.";
const AR = "أدخل تاريخ التسجيل في ضريبة القيمة المضافة عند انتقال الشركة من غير مسجلة إلى مسجلة.";
const BASE = {
  id: COMPANY_ID,
  name: "Synthetic Trading LLC",
  baseCurrency: "AED",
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
beforeEach(() => resetHarness());
afterEach(async () => {
  await unmountPage();
  useI18n.getState().setLocale("en");
});

async function open(row: Record<string, unknown>, locale: "en" | "ar") {
  useI18n.getState().setLocale(locale);
  setFixtures({ [`/api/companies/${COMPANY_ID}`]: { ...BASE, ...row } });
  const { default: CompanySettings } = await import("../../client/src/pages/CompanySettings");
  await renderPage(CompanySettings);
  await flushUntil(
    () =>
      (document.querySelector('[data-testid="input-company-name"]') as HTMLInputElement | null)
        ?.value === BASE.name
  );
}

describe.each([
  ["en", EN, /^Standard$/],
  ["ar", AR, /^قياسي$/],
] as const)("T-1093 company settings VAT registration date (%s)", (locale, message, standard) => {
  it("refuses Non-registered to registered without a date, next to the field, keeping typing", async () => {
    await open({ taxRegistrationType: "Non-registered" }, locale);
    await type(byTestId("input-company-name"), "Typed Name");
    await pickOption(byTestId("select-tax-registration-type"), standard);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    expect(apiCalls("PATCH")).toHaveLength(0);
    expect(document.body.textContent).toContain(message);
    expect((byTestId("input-company-name") as HTMLInputElement).value).toBe("Typed Name");
  });

  it("sends the change once a date is chosen", async () => {
    await open({ taxRegistrationType: "Non-registered" }, locale);
    await pickOption(byTestId("select-tax-registration-type"), standard);
    await pickDate(byTestId("input-tax-registration-date"), 12);
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    const patches = apiCalls("PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ taxRegistrationType: "Standard" });
    expect(patches[0].body.taxRegistrationDate).toBeTruthy();
    expect(document.body.textContent).not.toContain(message);
  });

  it("saves an unrelated change for an already registered company with no date", async () => {
    await open({ taxRegistrationType: "Standard", taxRegistrationDate: null }, locale);
    await type(byTestId("input-company-name"), "Edited Name");
    await submit(byTestId("button-save-company-settings"));
    await flush(20);
    expect(apiCalls("PATCH")).toHaveLength(1);
    expect(document.body.textContent).not.toContain(message);
  });
});
