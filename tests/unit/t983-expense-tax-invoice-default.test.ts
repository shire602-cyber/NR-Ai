// @vitest-environment jsdom
/**
 * T-983: the "Valid tax invoice" checkbox must show what the form submits. zod defaults
 * has_tax_invoice to true, so the form defaults must set it too (the first line and a claim
 * loaded for editing without the flag), or the box renders unticked while true is sent.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPANY_ID,
  buttonByText,
  click,
  editorPage,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  flush,
  renderPage,
  setFixtures,
  apiCalls,
  submit,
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

const DRAFT = {
  id: "ec000000-0000-4000-8000-000000000001",
  claim_number: "EC-001",
  title: "Client visit",
  description: null,
  status: "draft",
  total_amount: 0,
  items: [],
};
const ITEM = {
  id: "ei000000-0000-4000-8000-000000000001",
  expense_date: "2026-03-10",
  category: "Transport",
  description: "Taxi",
  amount: 120,
  vat_amount: 6,
};
const box = () => dialog().querySelector('button[role="checkbox"]') as HTMLElement;

/** Open the row's More actions menu and choose Edit (Radix opens on pointerdown). */
async function openEdit() {
  await flush(5);
  const trigger = document.querySelector<HTMLElement>('button[aria-label="More actions"]');
  expect(trigger, "row more-actions trigger").not.toBeNull();
  await act(async () => {
    trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  await flush(5);
  const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) =>
    /edit/i.test(m.textContent ?? "")
  );
  expect(edit, "Edit menu item").toBeTruthy();
  await act(async () => {
    edit!.click();
  });
  await flush(10);
}
async function closeDialog() {
  const cancel = buttonByText(/cancel/i, dialog());
  await click(cancel);
  await flush(5);
}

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

  it("shows the box ticked again after New claim follows an edit of a claim with an unticked line", async () => {
    const { default: ExpenseClaims } = await import("../../client/src/pages/ExpenseClaims");
    setFixtures({
      [`/api/companies/${COMPANY_ID}/expense-claims`]: [DRAFT],
      [`/api/expense-claims/${DRAFT.id}`]: {
        ...DRAFT,
        items: [{ ...ITEM, has_tax_invoice: false }],
      },
    });
    await renderPage(ExpenseClaims);
    await openEdit();
    await type(named("items.0.vat_amount"), "6");
    expect(box().getAttribute("aria-checked")).toBe("false");
    await closeDialog();
    await click(buttonByText(/new (expense )?claim/i));
    await type(named("items.0.vat_amount"), "6");
    expect(box().getAttribute("aria-checked")).toBe("true");
  });

  it("loads a claim without items with the box ticked and submits has_tax_invoice true", async () => {
    const { default: ExpenseClaims } = await import("../../client/src/pages/ExpenseClaims");
    setFixtures({
      [`/api/companies/${COMPANY_ID}/expense-claims`]: [DRAFT],
      [`/api/expense-claims/${DRAFT.id}`]: { ...DRAFT, items: [] },
    });
    await renderPage(ExpenseClaims);
    await openEdit();
    await type(named("items.0.description"), "Taxi");
    await type(named("items.0.amount"), "120");
    await type(named("items.0.vat_amount"), "6");
    expect(box().getAttribute("aria-checked")).toBe("true");
    const select = dialog().querySelector("select");
    await type(select, "Transport");
    await submit(dialog().querySelector('button[type="submit"]'));
    const patch = apiCalls("PATCH").find((c) => c.url === `/api/expense-claims/${DRAFT.id}`);
    expect(patch).toBeTruthy();
    const items = (patch!.body as { items: Array<{ has_tax_invoice: boolean }> }).items;
    expect(items).toHaveLength(1);
    expect(items[0].has_tax_invoice).toBe(true);
  });
});
