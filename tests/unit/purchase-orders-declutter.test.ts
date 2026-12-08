// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  COMPANY_ID,
  buttonByText,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";
import "../../client/src/lib/queryClient";
import PurchaseOrders from "../../client/src/pages/PurchaseOrders";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, isLoading: false }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const draftPo = {
  id: "po-draft",
  number: "PO-001",
  vendorName: "Acme Trading",
  status: "draft",
  companyId: COMPANY_ID,
  date: "2026-03-15",
  expectedDeliveryDate: "2026-03-20",
  currency: "AED",
  total: 100,
};

describe("[T-818] purchase order declutter", () => {
  beforeAll(async () => {
    // jsdom lacks the DOM APIs Radix Select calls when it opens.
    Element.prototype.scrollIntoView ??= () => undefined;
    await loadLocale("en");
  });
  afterEach(async () => {
    await unmountPage();
    useI18n.setState({ locale: "en" });
  });

  it("shows only valid lifecycle actions for a draft row", async () => {
    resetHarness();
    setFixtures({ [`/api/companies/${COMPANY_ID}/purchase-orders`]: [draftPo] });
    await renderPage(PurchaseOrders);
    await flushUntil(() => !!document.querySelector('[data-cell="actions"] button'));
    const buttons = [...document.querySelectorAll<HTMLElement>('[data-cell="actions"] button')];
    const trigger = buttons.find((b) => b.getAttribute("aria-haspopup") === "menu")!;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
      );
    });
    await flush();
    const menu = document.querySelector('[role="menu"]')!;
    const text = menu.textContent ?? "";
    expect(text).toContain("Mark as sent");
    expect(text).toContain("Cancel order");
    expect(text).toContain("Delete");
    expect(text).not.toMatch(/Receive/);
    expect(text).not.toMatch(/Convert to bill/);
    expect(text).not.toMatch(/Approve/);
  });

  it("offers 0% and 5% VAT only, and hides PO Number on create", async () => {
    resetHarness();
    setFixtures({});
    await renderPage(PurchaseOrders);
    await click(buttonByText(/new purchase order/i));
    expect(document.body.textContent).not.toContain("PO Number");
    expect(document.body.textContent).not.toContain("Assigned on save");
    const combos = [...document.querySelectorAll<HTMLElement>('[role="combobox"]')];
    const vat = combos.find((c) => /^\s*5%\s*$/.test(c.textContent ?? ""));
    expect(vat).toBeTruthy();
    await act(async () => {
      vat!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      );
    });
    await flush();
    const options = [...document.querySelectorAll('[role="option"]')].map((o) =>
      (o.textContent ?? "").trim()
    );
    expect(options).toEqual(["0%", "5%"]);
  });
});
