// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  COMPANY_ID,
  apiCalls,
  buttonByText,
  click,
  flush,
  flushUntil,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  submit,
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

  it("gives billed and cancelled rows no lifecycle menu, only Download PDF", async () => {
    resetHarness();
    setFixtures({
      [`/api/companies/${COMPANY_ID}/purchase-orders`]: [
        { ...draftPo, id: "po-billed", number: "PO-002", status: "billed" },
        { ...draftPo, id: "po-cancelled", number: "PO-003", status: "cancelled" },
      ],
    });
    await renderPage(PurchaseOrders);
    await flushUntil(() => document.querySelectorAll('[data-cell="actions"]').length === 2);
    for (const cell of document.querySelectorAll<HTMLElement>('[data-cell="actions"]')) {
      expect(cell.querySelector('[aria-label="Download PDF"]')).toBeTruthy();
      // The only menu content is the mobile copy of Download PDF, so the trigger is mobile-only.
      const trigger = cell.querySelector<HTMLElement>('button[aria-haspopup="menu"]');
      if (trigger) expect(trigger.className).toContain("md:hidden");
      if (trigger) {
        await act(async () => {
          trigger.dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false })
          );
        });
        await flush();
        const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')];
        expect(items.map((i) => (i.textContent ?? "").trim())).toEqual(["Download PDF"]);
        expect(document.querySelectorAll('[role="menu"] [role="separator"]')).toHaveLength(0);
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        await flush();
      }
    }
  });

  it("shows a legacy 10% line as 5% and saves it as 5%", async () => {
    resetHarness();
    setFixtures({
      [`/api/companies/${COMPANY_ID}/purchase-orders`]: [draftPo],
      "/api/purchase-orders/po-draft": {
        ...draftPo,
        vendorTrn: "",
        notes: "",
        lines: [{ description: "Legacy", quantity: 2, unitPrice: 50, vatRate: 0.1 }],
      },
    });
    await renderPage(PurchaseOrders);
    await flushUntil(() => !!document.querySelector('[data-cell="actions"] button'));
    await click(document.querySelector('[data-cell="actions"] [aria-label="Edit"]'));
    await flushUntil(() => !!document.querySelector('[data-testid="editor-shell-footer"]'));
    const combos = [...document.querySelectorAll<HTMLElement>('[role="combobox"]')];
    expect(combos.some((c) => /^\s*5%\s*$/.test(c.textContent ?? ""))).toBe(true);
    await submit(
      [...document.querySelectorAll("button")].find((b) =>
        /(save|update)/i.test(b.textContent ?? "")
      ) ?? null
    );
    await flushUntil(() => apiCalls("PUT").length > 0);
    const put = apiCalls("PUT")[0];
    expect(put.url).toBe("/api/purchase-orders/po-draft");
    expect((put.body as { lines: Array<{ vatRate: number }> }).lines[0].vatRate).toBe(0.05);
  });
});
