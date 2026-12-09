// @vitest-environment jsdom
/**
 * T-983: the "Valid tax invoice" checkbox must show what the form submits. zod defaults
 * has_tax_invoice to true, so the form defaults must set it too (the first line and a claim
 * loaded for editing without the flag), or the box renders unticked while true is sent.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  buttonByText,
  click,
  editorPage,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  type,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale } from "../../client/src/lib/i18n";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
beforeEach(() => {
  resetHarness();
});
afterEach(async () => {
  await unmountPage();
});

const dialog = () => (document.querySelector('[role="dialog"]') as HTMLElement) ?? editorPage();
const named = (name: string) => dialog().querySelector(`[name="${name}"]`);

describe("[T-983] expense claim tax-invoice checkbox", () => {
  it("shows the first line's Valid tax invoice box ticked, matching the submitted default", async () => {
    expect(COMPANY_ID).toBeTruthy();
    const { default: ExpenseClaims } = await import("../../client/src/pages/ExpenseClaims");
    await renderPage(ExpenseClaims);
    await click(buttonByText(/new (expense )?claim/i));
    // Entering VAT reveals the VAT fields, including the checkbox.
    await type(named("items.0.vat_amount"), "6");
    const box = dialog().querySelector('button[role="checkbox"]') as HTMLElement;
    expect(box).toBeTruthy();
    expect(box.getAttribute("aria-checked")).toBe("true");
  });
});
